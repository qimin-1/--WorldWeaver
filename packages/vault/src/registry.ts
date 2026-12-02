/**
 * Secret registry (§23.1, §23.8).
 *
 * Owns the metadata rows and the provider calls that go with them. Three rules:
 *
 *  1. **Material never enters the database.** The row stores a reference; `provider.create`
 *     receives the material and nothing here writes it anywhere else.
 *  2. **Revocation keeps the history.** The metadata row survives with `revoked_at` set and the
 *     material destroyed, so the audit trail can still say a secret existed and when it died.
 *  3. **Rotation is a provider operation plus an audit event.** The reference stays stable, so a
 *     grant issued before rotation still resolves — the point of rotation is that the *value*
 *     changed, not that consumers need rewiring.
 */

import { and, eq, isNull } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { tables, type Tx } from '@world-harness/events';

import { appendVaultEvent, VAULT_EVENTS } from './events.js';
import type { SecretMetadataView, SecretProvider } from './types.js';

export interface SecretDeps {
  readonly provider: SecretProvider;
}

export interface CreateSecretInput {
  readonly tenantId: string;
  readonly name: string;
  readonly material: string;
  readonly scopes?: readonly string[];
  readonly expiresAtMs?: number;
  readonly actorId: string;
  readonly nowMs: number;
}

export async function createSecret(
  tx: Tx,
  deps: SecretDeps,
  input: CreateSecretInput,
): Promise<SecretMetadataView> {
  const secretId = newId();
  // Opaque reference: opaque enough that it reveals nothing, unique enough to be a filename.
  const reference = `${secretId}`;
  await deps.provider.create(reference, input.material);

  const [row] = await tx
    .insert(tables.secretsMetadata)
    .values({
      id: secretId,
      tenantId: input.tenantId,
      name: input.name,
      providerKind: deps.provider.kind,
      vaultRef: reference,
      scopes: [...(input.scopes ?? [])],
      ...(input.expiresAtMs === undefined ? {} : { expiresAt: new Date(input.expiresAtMs) }),
    })
    .returning();

  if (row === undefined) throw new Error('secret metadata insert returned no row');

  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.created,
    { secret_id: secretId, secret_name: input.name },
    input.nowMs,
    input.actorId,
  );

  return viewOf(row);
}

export interface RotateSecretInput {
  readonly tenantId: string;
  readonly secretId: string;
  readonly material: string;
  readonly actorId: string;
  readonly nowMs: number;
}

export async function rotateSecret(
  tx: Tx,
  deps: SecretDeps,
  input: RotateSecretInput,
): Promise<SecretMetadataView> {
  const [row] = await tx
    .select()
    .from(tables.secretsMetadata)
    .where(
      and(
        eq(tables.secretsMetadata.id, input.secretId),
        eq(tables.secretsMetadata.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined) throw new Error('unknown secret');
  if (row.revokedAt !== null) throw new Error('a revoked secret cannot be rotated');

  await deps.provider.rotate(row.vaultRef, input.material);

  const [updated] = await tx
    .update(tables.secretsMetadata)
    .set({ rotatedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(eq(tables.secretsMetadata.id, input.secretId))
    .returning();

  if (updated === undefined) throw new Error('secret rotation returned no row');

  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.rotated,
    { secret_id: input.secretId, secret_name: row.name },
    input.nowMs,
    input.actorId,
  );

  return viewOf(updated);
}

/** Revoke and destroy. Grants issued earlier stop resolving; the metadata stays for audit. */
export async function revokeSecret(
  tx: Tx,
  deps: SecretDeps,
  input: { tenantId: string; secretId: string; actorId: string; reason: string; nowMs: number },
): Promise<SecretMetadataView> {
  const [row] = await tx
    .select()
    .from(tables.secretsMetadata)
    .where(
      and(
        eq(tables.secretsMetadata.id, input.secretId),
        eq(tables.secretsMetadata.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined) throw new Error('unknown secret');
  if (row.revokedAt !== null) return viewOf(row);

  await deps.provider.remove(row.vaultRef);

  const [updated] = await tx
    .update(tables.secretsMetadata)
    .set({ revokedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(eq(tables.secretsMetadata.id, input.secretId))
    .returning();

  if (updated === undefined) throw new Error('secret revocation returned no row');

  await appendVaultEvent(
    tx,
    input.tenantId,
    VAULT_EVENTS.revoked,
    { secret_id: input.secretId, secret_name: row.name, reason: input.reason },
    input.nowMs,
    input.actorId,
  );

  return viewOf(updated);
}

/**
 * Metadata for the UI. There is no variant of this function that returns material — the vault
 * panel and the API are built on this shape (§23.8, §49.7).
 */
export async function listSecrets(
  tx: Tx,
  tenantId: string,
): Promise<readonly SecretMetadataView[]> {
  const rows = await tx
    .select()
    .from(tables.secretsMetadata)
    .where(eq(tables.secretsMetadata.tenantId, tenantId))
    .orderBy(tables.secretsMetadata.createdAt);

  return rows.map(viewOf);
}

/** Active secrets only — the set a grant may reference. */
export async function findUsableSecret(
  tx: Tx,
  tenantId: string,
  secretId: string,
): Promise<{ readonly id: string; readonly name: string; readonly vaultRef: string } | null> {
  const [row] = await tx
    .select()
    .from(tables.secretsMetadata)
    .where(
      and(
        eq(tables.secretsMetadata.id, secretId),
        eq(tables.secretsMetadata.tenantId, tenantId),
        isNull(tables.secretsMetadata.revokedAt),
      ),
    );

  return row === undefined ? null : { id: row.id, name: row.name, vaultRef: row.vaultRef };
}

function viewOf(row: typeof tables.secretsMetadata.$inferSelect): SecretMetadataView {
  return {
    secret_id: row.id,
    name: row.name,
    provider_kind: row.providerKind,
    scopes: Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
    created_at: row.createdAt.toISOString(),
    rotated_at: row.rotatedAt?.toISOString() ?? null,
    expires_at: row.expiresAt?.toISOString() ?? null,
    revoked_at: row.revokedAt?.toISOString() ?? null,
  };
}
