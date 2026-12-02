/**
 * Durable tool operations and the idempotency ledger (WH-SPEC-001 §11.5, §40.4).
 *
 * A tool call that can spend money or change a service must be recoverable after a crash. That
 * requires more than a function call: the operation has a row, a stable idempotency key, the hash
 * of its normalised input, the provider's operation id the moment it is known, and a status that
 * follows §30.2.
 *
 * The unique index on `(tenant, capability, idempotency_key)` is the enforcement. A pre-check
 * exists only to produce `IDEMPOTENCY_CONFLICT` early; two concurrent callers still race to the
 * database and exactly one row wins.
 *
 * `unknown` is deliberately not retryable. It moves to `reconciling`, and only a reconciliation
 * result can move it to `succeeded` or `failed` (§6.5, §47.5).
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import { newId, ProtocolError } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

export const OPERATION_STAGES = [
  'requested',
  'validated',
  'authorized',
  'lease_pending',
  'leased',
  'dispatched',
  'running',
  'succeeded',
  'failed',
  'unknown',
  'reconciling',
  'verified',
  'failed_verification',
  'released',
  'cancelled',
] as const;

export type OperationStage = (typeof OPERATION_STAGES)[number];

const TRANSITIONS: Readonly<Record<OperationStage, readonly OperationStage[]>> = {
  requested: ['validated', 'failed', 'cancelled'],
  validated: ['authorized', 'failed', 'cancelled'],
  authorized: ['lease_pending', 'failed', 'cancelled'],
  lease_pending: ['leased', 'failed', 'cancelled'],
  leased: ['dispatched', 'failed', 'cancelled'],
  dispatched: ['running', 'succeeded', 'failed', 'unknown'],
  running: ['succeeded', 'failed', 'unknown', 'cancelled'],
  succeeded: ['verified', 'failed_verification', 'released'],
  failed: ['released'],
  unknown: ['reconciling', 'released'],
  reconciling: ['succeeded', 'failed', 'unknown', 'released'],
  verified: ['released'],
  failed_verification: ['released'],
  released: [],
  cancelled: [],
};

export function canAdvanceOperation(from: OperationStage, to: OperationStage): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface OperationView {
  readonly operation_id: string;
  readonly task_attempt_id: string;
  readonly capability_id: string;
  readonly idempotency_key: string;
  readonly normalized_input_hash: string;
  readonly provider_operation_id: string | null;
  readonly status: OperationStage;
  readonly result_artifact_id: string | null;
  readonly last_known_state: Record<string, unknown> | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function toView(row: typeof tables.toolOperations.$inferSelect): OperationView {
  return {
    operation_id: row.id,
    task_attempt_id: row.taskAttemptId,
    capability_id: row.capabilityId,
    idempotency_key: row.idempotencyKey,
    normalized_input_hash: row.normalizedInputHash,
    provider_operation_id: row.providerOperationId,
    status: row.status as OperationStage,
    result_artifact_id: row.resultArtifactId,
    last_known_state: row.lastKnownState as Record<string, unknown> | null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export interface BeginOperationInput {
  readonly tenantId: string;
  readonly taskAttemptId: string;
  readonly capabilityId: string;
  readonly idempotencyKey: string;
  readonly normalizedInputHash: string;
  readonly nowMs?: number;
}

/**
 * Create the operation, or return the existing one for the same key and input.
 *
 * A replay is not an error: the caller must be able to report "this already ran" without executing
 * again. A different input under the same key is a conflict, not a replay.
 */
export async function beginOperation(
  tx: Tx,
  input: BeginOperationInput,
): Promise<{ readonly operation: OperationView; readonly replayed: boolean }> {
  if (input.idempotencyKey.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an operation needs an idempotency key');
  }

  const existing = await tx
    .select()
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, input.tenantId),
        eq(tables.toolOperations.capabilityId, input.capabilityId),
        eq(tables.toolOperations.idempotencyKey, input.idempotencyKey),
      ),
    )
    .limit(1);

  const row = existing[0];
  if (row !== undefined) {
    if (row.normalizedInputHash !== input.normalizedInputHash) {
      throw new ProtocolError(
        'IDEMPOTENCY_CONFLICT',
        'the same idempotency key was used with different arguments',
        { details: { operation_id: row.id } },
      );
    }
    return { operation: toView(row), replayed: true };
  }

  const nowMs = input.nowMs ?? Date.now();
  const id = newId(nowMs);
  const [created] = await tx
    .insert(tables.toolOperations)
    .values({
      id,
      tenantId: input.tenantId,
      taskAttemptId: input.taskAttemptId,
      capabilityId: input.capabilityId,
      idempotencyKey: input.idempotencyKey,
      normalizedInputHash: input.normalizedInputHash,
      providerOperationId: null,
      status: 'requested',
      resultArtifactId: null,
      lastKnownState: null,
      createdAt: new Date(nowMs),
      updatedAt: new Date(nowMs),
    })
    .returning();

  return { operation: toView(created!), replayed: false };
}

export interface AdvanceOperationInput {
  readonly tenantId: string;
  readonly operationId: string;
  readonly toStage: OperationStage;
  readonly providerOperationId?: string | null;
  readonly resultArtifactId?: string | null;
  readonly lastKnownState?: Record<string, unknown> | null;
  readonly nowMs?: number;
}

/** Move an operation to its next stage, refusing a skip or a reopened terminal row. */
export async function advanceOperation(
  tx: Tx,
  input: AdvanceOperationInput,
): Promise<OperationView> {
  const nowMs = input.nowMs ?? Date.now();
  const rows = await tx
    .select()
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, input.tenantId),
        eq(tables.toolOperations.id, input.operationId),
      ),
    )
    .for('update');

  const row = rows[0];
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'tool operation does not exist');
  }
  const from = row.status as OperationStage;
  if (!canAdvanceOperation(from, input.toStage)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `cannot move a tool operation from ${from} to ${input.toStage}`,
      { details: { from, to: input.toStage, allowed: TRANSITIONS[from] } },
    );
  }

  const [updated] = await tx
    .update(tables.toolOperations)
    .set({
      status: input.toStage,
      providerOperationId:
        input.providerOperationId === undefined
          ? row.providerOperationId
          : input.providerOperationId,
      resultArtifactId:
        input.resultArtifactId === undefined ? row.resultArtifactId : input.resultArtifactId,
      lastKnownState:
        input.lastKnownState === undefined
          ? row.lastKnownState
          : input.lastKnownState === null
            ? null
            : { ...(row.lastKnownState as object), ...input.lastKnownState },
      updatedAt: new Date(nowMs),
    })
    .where(eq(tables.toolOperations.id, row.id))
    .returning();

  return toView(updated!);
}

/**
 * Persist the provider's operation id without changing the stage.
 *
 * Used the moment the provider returns an id, which may be before the first progress event.
 */
export async function recordProviderOperationId(
  tx: Tx,
  tenantId: string,
  operationId: string,
  providerOperationId: string,
): Promise<void> {
  const rows = await tx
    .update(tables.toolOperations)
    .set({ providerOperationId, updatedAt: new Date() })
    .where(
      and(eq(tables.toolOperations.tenantId, tenantId), eq(tables.toolOperations.id, operationId)),
    )
    .returning({ id: tables.toolOperations.id });
  if (rows.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'tool operation does not exist');
  }
}

/** Look up an operation by its idempotency key, for a replay path. */
export async function findOperation(
  db: Db | Tx,
  tenantId: string,
  capabilityId: string,
  idempotencyKey: string,
): Promise<OperationView | null> {
  const rows = await db
    .select()
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, tenantId),
        eq(tables.toolOperations.capabilityId, capabilityId),
        eq(tables.toolOperations.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

export async function getOperation(
  db: Db,
  tenantId: string,
  operationId: string,
): Promise<OperationView | null> {
  const rows = await db
    .select()
    .from(tables.toolOperations)
    .where(
      and(eq(tables.toolOperations.tenantId, tenantId), eq(tables.toolOperations.id, operationId)),
    )
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

export async function listOperations(
  db: Db,
  tenantId: string,
  options: { readonly taskAttemptId?: string; readonly limit?: number } = {},
): Promise<readonly OperationView[]> {
  const where =
    options.taskAttemptId === undefined
      ? eq(tables.toolOperations.tenantId, tenantId)
      : and(
          eq(tables.toolOperations.tenantId, tenantId),
          eq(tables.toolOperations.taskAttemptId, options.taskAttemptId),
        );

  const rows = await db
    .select()
    .from(tables.toolOperations)
    .where(where)
    .orderBy(desc(tables.toolOperations.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));
  return rows.map(toView);
}

/**
 * Reconcile an unknown result.
 *
 * `confirmed` records what the provider or the real resource actually shows. It never erases the
 * period of uncertainty: `last_known_state` keeps the reconciliation evidence, including the
 * original `unknown` status, so the record still says "we did not know for a while".
 */
export async function reconcileOperation(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly operationId: string;
    readonly outcome: 'succeeded' | 'failed' | 'still_unknown';
    readonly providerOperationId?: string | null;
    readonly evidence?: Record<string, unknown>;
    readonly nowMs?: number;
  },
): Promise<OperationView> {
  const nowMs = input.nowMs ?? Date.now();
  const rows = await tx
    .select()
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, input.tenantId),
        eq(tables.toolOperations.id, input.operationId),
      ),
    )
    .for('update');

  const row = rows[0];
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'tool operation does not exist');
  }
  if (row.status !== 'unknown' && row.status !== 'reconciling') {
    throw new ProtocolError('VALIDATION_FAILED', `cannot reconcile an operation in ${row.status}`);
  }

  const target: OperationStage =
    input.outcome === 'succeeded'
      ? 'succeeded'
      : input.outcome === 'failed'
        ? 'failed'
        : 'reconciling';

  const [updated] = await tx
    .update(tables.toolOperations)
    .set({
      status: target,
      providerOperationId:
        input.providerOperationId === undefined
          ? row.providerOperationId
          : input.providerOperationId,
      lastKnownState: {
        ...(row.lastKnownState as object),
        reconciliation: {
          outcome: input.outcome,
          at: new Date(nowMs).toISOString(),
          ...(input.evidence ?? {}),
        },
      },
      updatedAt: new Date(nowMs),
    })
    .where(eq(tables.toolOperations.id, row.id))
    .returning();

  return toView(updated!);
}

/** Count operations stuck in `unknown`, for the daily check (§47.1). */
export async function countUnknownOperations(tx: Tx, tenantId: string): Promise<number> {
  const [row] = await tx
    .select({ value: sql<string>`count(*)` })
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, tenantId),
        eq(tables.toolOperations.status, 'unknown'),
      ),
    );
  return Number(row?.value ?? 0);
}
