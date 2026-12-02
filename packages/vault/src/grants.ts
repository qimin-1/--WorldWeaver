/**
 * Secret grants (§23.2, §44.6).
 *
 * A grant is the only way material leaves the vault, and it is bounded five ways: task,
 * capability, target service, node (optional) and a use count with an expiry. Consumption is
 * serialised with `SELECT … FOR UPDATE`, so two concurrent calls cannot both take the last use.
 *
 * The resolved material is returned in a type (`ResolvedSecret`) that no other module accepts:
 * callers pass it straight to a provider invocation and drop it. Nothing in this package logs,
 * serialises or stores it.
 */

import { and, eq, sql } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { tables, type Tx } from '@world-harness/events';

import { appendVaultEvent, VAULT_EVENTS } from './events.js';
import { findUsableSecret } from './registry.js';
import type { GrantRefusal, ResolvedSecret, SecretGrantView, SecretProvider } from './types.js';

export class GrantRefusedError extends Error {
  constructor(readonly refusal: GrantRefusal) {
    super(refusal);
    this.name = 'GrantRefusedError';
  }
}

export interface IssueGrantInput {
  readonly tenantId: string;
  readonly secretId: string;
  readonly taskId: string;
  readonly attemptId?: string;
  readonly capability: string;
  readonly targetService: string;
  readonly nodeId?: string;
  readonly maxUses?: number;
  readonly ttlMs: number;
  readonly actorId: string;
  readonly nowMs: number;
}

export interface ConsumeGrantInput {
  readonly tenantId: string;
  readonly grantId: string;
  readonly taskId: string;
  readonly capability: string;
  readonly targetService: string;
  readonly nodeId?: string;
  readonly nowMs: number;
}

export async function issueGrant(
  tx: Tx,
  deps: { readonly provider: SecretProvider },
  input: IssueGrantInput,
): Promise<SecretGrantView> {
  // The provider is not used to issue a grant — the material stays in the vault until a use —
  // but it is required by the signature so a caller cannot issue a grant without proving which
  // provider will resolve it.
  void deps;
  const secret = await findUsableSecret(tx, input.tenantId, input.secretId);
  if (secret === null) throw new GrantRefusedError('SECRET_REVOKED');

  const maxUses = input.maxUses ?? 1;
  if (!Number.isInteger(maxUses) || maxUses < 1)
    throw new Error('maxUses must be a positive integer');
  if (input.ttlMs <= 0) throw new Error('a grant must have a positive lifetime');

  const grantId = newId();
  const [row] = await tx
    .insert(tables.secretGrants)
    .values({
      id: grantId,
      tenantId: input.tenantId,
      secretId: input.secretId,
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      capabilityName: input.capability,
      targetService: input.targetService,
      nodeId: input.nodeId ?? null,
      maxUses,
      usedCount: 0,
      expiresAt: new Date(input.nowMs + input.ttlMs),
    })
    .returning();

  if (row === undefined) throw new Error('grant insert returned no row');

  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.granted,
    {
      secret_id: input.secretId,
      secret_name: secret.name,
      grant_id: grantId,
      task_id: input.taskId,
      capability: input.capability,
      target_service: input.targetService,
      uses_left: maxUses,
    },
    input.nowMs,
    input.actorId,
  );

  return grantView(row, secret.name);
}

/**
 * Consume one use and resolve the material.
 *
 * Every refusal is a typed error with an audit event, so a denied use is as visible as a
 * successful one — "the grant silently did nothing" is how privileged actions go unnoticed.
 */
export async function consumeGrant(
  tx: Tx,
  deps: { readonly provider: SecretProvider },
  input: ConsumeGrantInput,
): Promise<ResolvedSecret> {
  const [row] = await tx
    .select()
    .from(tables.secretGrants)
    .where(
      and(
        eq(tables.secretGrants.id, input.grantId),
        eq(tables.secretGrants.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined) throw await refuse(tx, input, 'GRANT_NOT_FOUND', 'unknown grant');

  const secret = await findUsableSecret(tx, input.tenantId, row.secretId);
  if (secret === null) throw await refuse(tx, input, 'SECRET_REVOKED', 'revoked secret');

  const refusal = checkBinding(row, input);
  if (refusal !== null) {
    throw await refuse(tx, input, refusal, secret.name);
  }

  const material = await deps.provider.read(secret.vaultRef).catch(() => null);
  if (material === null) {
    throw await refuse(tx, input, 'SECRET_UNAVAILABLE', secret.name);
  }

  const [updated] = await tx
    .update(tables.secretGrants)
    .set({ usedCount: sql`${tables.secretGrants.usedCount} + 1` })
    .where(eq(tables.secretGrants.id, row.id))
    .returning();

  if (updated === undefined) throw new Error('grant update returned no row');

  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.used,
    {
      secret_id: row.secretId,
      secret_name: secret.name,
      grant_id: row.id,
      task_id: row.taskId,
      capability: row.capabilityName,
      target_service: row.targetService,
      uses_left: updated.maxUses - updated.usedCount,
    },
    input.nowMs,
  );

  return { grant: grantView(updated, secret.name), material, secret_name: secret.name };
}

function checkBinding(
  row: typeof tables.secretGrants.$inferSelect,
  input: ConsumeGrantInput,
): GrantRefusal | null {
  if (row.revokedAt !== null) return 'GRANT_REVOKED';
  if (row.expiresAt.getTime() <= input.nowMs) return 'GRANT_EXPIRED';
  if (row.usedCount >= row.maxUses) return 'GRANT_EXHAUSTED';
  if (row.taskId !== input.taskId) return 'GRANT_NOT_BOUND';
  if (row.capabilityName !== input.capability) return 'GRANT_NOT_BOUND';
  if (row.targetService !== input.targetService) return 'GRANT_NOT_BOUND';
  // A node-bound grant may only be used from that node; an unbound one may be used anywhere.
  if (row.nodeId !== null && row.nodeId !== input.nodeId) return 'GRANT_NOT_BOUND';
  return null;
}

async function refuse(
  tx: Tx,
  input: ConsumeGrantInput,
  refusal: GrantRefusal,
  secretName: string,
): Promise<GrantRefusedError> {
  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.grantDenied,
    {
      secret_id: (await grantSecretId(tx, input.grantId)) ?? 'unknown',
      secret_name: secretName,
      grant_id: input.grantId,
      task_id: input.taskId,
      capability: input.capability,
      target_service: input.targetService,
      reason: refusal,
    },
    input.nowMs,
  );
  return new GrantRefusedError(refusal);
}

async function grantSecretId(tx: Tx, grantId: string): Promise<string | null> {
  const [row] = await tx
    .select({ secretId: tables.secretGrants.secretId })
    .from(tables.secretGrants)
    .where(eq(tables.secretGrants.id, grantId));
  return row?.secretId ?? null;
}

export async function revokeGrant(
  tx: Tx,
  input: { tenantId: string; grantId: string; actorId: string; reason: string; nowMs: number },
): Promise<boolean> {
  const [row] = await tx
    .select()
    .from(tables.secretGrants)
    .where(
      and(
        eq(tables.secretGrants.id, input.grantId),
        eq(tables.secretGrants.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined || row.revokedAt !== null) return false;

  await tx
    .update(tables.secretGrants)
    .set({ revokedAt: new Date(input.nowMs) })
    .where(eq(tables.secretGrants.id, input.grantId));

  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.revoked,
    {
      secret_id: row.secretId,
      secret_name: '',
      grant_id: row.id,
      task_id: row.taskId,
      reason: input.reason,
    },
    input.nowMs,
    input.actorId,
  );

  return true;
}

/** Revoke every live grant for a task — the first move when a task is cancelled or a node dies. */
export async function revokeGrantsForTask(
  tx: Tx,
  input: { tenantId: string; taskId: string; actorId: string; reason: string; nowMs: number },
): Promise<number> {
  const rows = await tx
    .select()
    .from(tables.secretGrants)
    .where(
      and(
        eq(tables.secretGrants.tenantId, input.tenantId),
        eq(tables.secretGrants.taskId, input.taskId),
        sql`${tables.secretGrants.revokedAt} is null`,
      ),
    )
    .for('update');

  for (const row of rows) {
    await tx
      .update(tables.secretGrants)
      .set({ revokedAt: new Date(input.nowMs) })
      .where(eq(tables.secretGrants.id, row.id));

    await appendVaultEvent(
      tx,
      input.tenantId,
      VAULT_EVENTS.revoked,
      {
        secret_id: row.secretId,
        secret_name: '',
        grant_id: row.id,
        task_id: row.taskId,
        reason: input.reason,
      },
      input.nowMs,
      input.actorId,
    );
  }

  return rows.length;
}

export async function grantsForTask(
  tx: Tx,
  tenantId: string,
  taskId: string,
): Promise<readonly SecretGrantView[]> {
  const rows = await tx
    .select()
    .from(tables.secretGrants)
    .where(and(eq(tables.secretGrants.tenantId, tenantId), eq(tables.secretGrants.taskId, taskId)))
    .orderBy(tables.secretGrants.createdAt);

  const names = new Map<string, string>();
  if (rows.length > 0) {
    const secrets = await tx
      .select({ id: tables.secretsMetadata.id, name: tables.secretsMetadata.name })
      .from(tables.secretsMetadata)
      .where(eq(tables.secretsMetadata.tenantId, tenantId));
    for (const secret of secrets) names.set(secret.id, secret.name);
  }

  return rows.map((row) => grantView(row, names.get(row.secretId) ?? ''));
}

function grantView(
  row: typeof tables.secretGrants.$inferSelect,
  secretName: string,
): SecretGrantView {
  return {
    grant_id: row.id,
    secret_id: row.secretId,
    secret_name: secretName,
    task_id: row.taskId,
    capability: row.capabilityName,
    target_service: row.targetService,
    node_id: row.nodeId,
    max_uses: row.maxUses,
    used_count: row.usedCount,
    expires_at: row.expiresAt.toISOString(),
    revoked_at: row.revokedAt?.toISOString() ?? null,
  };
}
