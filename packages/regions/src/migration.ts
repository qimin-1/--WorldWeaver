/**
 * Region migration state machine (WH-SPEC-001 §30.5, §39.2).
 *
 * A migration is a *run*, not a flag on the region: it has its own identity, stage, plan and
 * failure reason, so an operator can answer "where is it, what failed, and is the old side still
 * serving?" without reading logs.
 *
 * The stage graph below is the one from §30.5. Two properties are enforced in code:
 *
 *  - **No skipping.** `requested → snapshotting` is refused; a run must pass through validating.
 *    Skipping validation is how a snapshot gets taken of an inconsistent region.
 *  - **No concurrent run per region.** The partial unique index in the schema is the real
 *    enforcement; the application check only produces a clearer error. A second request cannot
 *    win a race against the database.
 *
 * Data consistency: if the region is still accepting writes (`active`/`degraded`) when a migration
 * is requested, the plan must declare `read_only_during_transfer`. The alternative — silently
 * copying a live region — is exactly the inconsistency §30.5 forbids.
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import { newId, ProtocolError, REGION_EVENTS } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

export const MIGRATION_STAGES = [
  'requested',
  'validating',
  'snapshotting',
  'draining',
  'transferring',
  'restoring',
  'verifying',
  'cutover',
  'completed',
] as const;

export const MIGRATION_TERMINAL_STAGES = ['completed', 'cancelled'] as const;

export const MIGRATION_FAILURE_STAGES = ['rolling_back', 'manual_recovery'] as const;

export type MigrationStage =
  | (typeof MIGRATION_STAGES)[number]
  | (typeof MIGRATION_FAILURE_STAGES)[number]
  | (typeof MIGRATION_TERMINAL_STAGES)[number];

/**
 * Allowed transitions. A forward edge is one step only; failure edges are available from every
 * non-terminal stage; cancellation is only safe before traffic has moved.
 */
const TRANSITIONS: Readonly<Record<MigrationStage, readonly MigrationStage[]>> = {
  requested: ['validating', 'cancelled', 'manual_recovery'],
  validating: ['snapshotting', 'manual_recovery', 'cancelled'],
  snapshotting: ['draining', 'rolling_back', 'manual_recovery'],
  draining: ['transferring', 'rolling_back', 'manual_recovery'],
  transferring: ['restoring', 'rolling_back', 'manual_recovery'],
  restoring: ['verifying', 'rolling_back', 'manual_recovery'],
  verifying: ['cutover', 'rolling_back', 'manual_recovery'],
  cutover: ['completed', 'rolling_back', 'manual_recovery'],
  rolling_back: ['manual_recovery', 'cancelled'],
  manual_recovery: ['rolling_back', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function canAdvance(from: MigrationStage, to: MigrationStage): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface MigrationPlan {
  readonly maintenance_window: string;
  readonly data_plan: string;
  readonly read_only_during_transfer: boolean;
  readonly snapshot_ref?: string | null;
  /** Filled by the service: the region state to restore when the run completes. */
  readonly previous_region_state?: string;
}

export interface MigrationView {
  readonly migration_id: string;
  readonly region_id: string;
  readonly from_node_id: string | null;
  readonly to_node_id: string;
  readonly stage: MigrationStage;
  readonly plan: MigrationPlan;
  readonly requested_by: string;
  readonly reason: string;
  readonly failure_reason: string | null;
  readonly requested_at: string;
  readonly completed_at: string | null;
}

export interface RequestMigrationInput {
  readonly tenantId: string;
  readonly regionId: string;
  readonly fromNodeId?: string | null;
  readonly toNodeId: string;
  readonly plan: MigrationPlan;
  readonly requestedBy: string;
  readonly reason: string;
  readonly nowMs?: number;
}

function toView(row: typeof tables.regionMigrations.$inferSelect): MigrationView {
  return {
    migration_id: row.id,
    region_id: row.regionId,
    from_node_id: row.fromNodeId,
    to_node_id: row.toNodeId,
    stage: row.stage as MigrationStage,
    plan: row.plan as MigrationPlan,
    requested_by: row.requestedBy,
    reason: row.reason,
    failure_reason: row.failureReason,
    requested_at: row.requestedAt.toISOString(),
    completed_at: row.completedAt?.toISOString() ?? null,
  };
}

async function appendMigrationEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly regionId: string;
    readonly migrationId: string;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly nowMs: number;
    readonly principalId?: string;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'region-migration' },
      subject: { kind: 'region_migration', id: input.migrationId },
      region_id: input.regionId,
      sensitivity: 'internal',
      ...(input.principalId === undefined ? {} : { principal_id: input.principalId }),
      event_type: input.eventType,
      data: { migration_id: input.migrationId, region_id: input.regionId, ...input.data },
    },
    newId(),
  );
}

function assertPlan(plan: MigrationPlan): void {
  if (plan.maintenance_window.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a migration needs a maintenance window');
  }
  if (plan.data_plan.trim().length < 10) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a migration needs a data plan (snapshot, transfer, verify, cut over)',
    );
  }
  if (typeof plan.read_only_during_transfer !== 'boolean') {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'read_only_during_transfer must be stated explicitly',
    );
  }
}

/** Create a migration run. Refuses a second active run and an inconsistent source region. */
export async function requestMigration(
  tx: Tx,
  input: RequestMigrationInput,
): Promise<MigrationView> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a migration must record a reason');
  }
  if (input.toNodeId.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a migration needs a target node');
  }
  assertPlan(input.plan);

  const nowMs = input.nowMs ?? Date.now();

  const regions = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .limit(1);
  const region = regions[0];
  if (region === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'region does not exist', {
      details: { region_id: input.regionId },
    });
  }
  if (region.actualState === 'retired' || region.actualState === 'failed') {
    throw new ProtocolError('REGION_NOT_ACTIVE', `region is ${region.actualState}`);
  }

  // A live region must be made read-only for the transfer; otherwise the copy is inconsistent.
  if (
    (region.actualState === 'active' || region.actualState === 'degraded') &&
    input.plan.read_only_during_transfer !== true
  ) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a region still accepting writes must declare read_only_during_transfer (§30.5)',
      { details: { actual_state: region.actualState } },
    );
  }

  const target = await tx
    .select({ id: tables.nodes.id, status: tables.nodes.status })
    .from(tables.nodes)
    .where(and(eq(tables.nodes.tenantId, input.tenantId), eq(tables.nodes.id, input.toNodeId)))
    .limit(1);
  const targetNode = target[0];
  if (targetNode === undefined) {
    throw new ProtocolError('NODE_OFFLINE', 'target node is not enrolled');
  }
  if (targetNode.status !== 'active' && targetNode.status !== 'degraded') {
    throw new ProtocolError('NODE_OFFLINE', `target node is ${targetNode.status}`, {
      details: { node_id: input.toNodeId, status: targetNode.status },
    });
  }

  const active = await tx
    .select({ id: tables.regionMigrations.id })
    .from(tables.regionMigrations)
    .where(
      and(
        eq(tables.regionMigrations.tenantId, input.tenantId),
        eq(tables.regionMigrations.regionId, input.regionId),
        sql`${tables.regionMigrations.stage} not in ('completed','cancelled','manual_recovery')`,
      ),
    )
    .limit(1);
  if (active[0] !== undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'another migration is already active', {
      details: { migration_id: active[0].id },
    });
  }

  const id = newId(nowMs);
  const plan: MigrationPlan = {
    ...input.plan,
    previous_region_state: region.actualState,
  };

  await tx.insert(tables.regionMigrations).values({
    id,
    tenantId: input.tenantId,
    regionId: input.regionId,
    fromNodeId: input.fromNodeId ?? null,
    toNodeId: input.toNodeId,
    stage: 'requested',
    plan,
    requestedBy: input.requestedBy,
    reason: input.reason,
    failureReason: null,
    requestedAt: new Date(nowMs),
    completedAt: null,
    createdAt: new Date(nowMs),
    updatedAt: new Date(nowMs),
  });

  await appendMigrationEvent(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    migrationId: id,
    eventType: REGION_EVENTS.migrationRequested,
    data: {
      from_node_id: input.fromNodeId ?? null,
      to_node_id: input.toNodeId,
      reason: input.reason,
    },
    nowMs,
    principalId: input.requestedBy,
  });

  const rows = await tx
    .select()
    .from(tables.regionMigrations)
    .where(eq(tables.regionMigrations.id, id));
  return toView(rows[0]!);
}

/**
 * Move a run to its next stage.
 *
 * The region's `actual_state` follows the run: `draining` while draining, `migrating` while data
 * is moving, and back to the state it had before the run when completed. That keeps the world map
 * honest — a region being copied is not "active".
 */
export async function advanceMigration(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly migrationId: string;
    readonly toStage: MigrationStage;
    readonly actor: string;
    readonly failureReason?: string;
    readonly nowMs?: number;
  },
): Promise<MigrationView> {
  const nowMs = input.nowMs ?? Date.now();
  const rows = await tx
    .select()
    .from(tables.regionMigrations)
    .where(
      and(
        eq(tables.regionMigrations.tenantId, input.tenantId),
        eq(tables.regionMigrations.id, input.migrationId),
      ),
    )
    .for('update');

  const row = rows[0];
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'migration does not exist');
  }

  const from = row.stage as MigrationStage;
  if (!canAdvance(from, input.toStage)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `cannot move a migration from ${from} to ${input.toStage}`,
      {
        details: { from, to: input.toStage, allowed: TRANSITIONS[from] },
      },
    );
  }

  const plan = row.plan as MigrationPlan;
  const previousState = plan.previous_region_state ?? 'active';
  const isFailure = (MIGRATION_FAILURE_STAGES as readonly string[]).includes(input.toStage);

  if (isFailure && (input.failureReason ?? '').trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a failed migration must record why');
  }

  let regionState: string | null = null;
  if (input.toStage === 'draining') regionState = 'draining';
  if (input.toStage === 'transferring' || input.toStage === 'restoring') regionState = 'migrating';
  if (input.toStage === 'completed') regionState = previousState;
  if (isFailure || input.toStage === 'cancelled') regionState = 'paused';

  const terminal =
    input.toStage === 'completed' ||
    input.toStage === 'cancelled' ||
    (MIGRATION_FAILURE_STAGES as readonly string[]).includes(input.toStage);

  const [updated] = await tx
    .update(tables.regionMigrations)
    .set({
      stage: input.toStage,
      failureReason: isFailure ? (input.failureReason ?? null) : row.failureReason,
      completedAt: terminal ? new Date(nowMs) : null,
      updatedAt: new Date(nowMs),
      version: sql`${tables.regionMigrations.version} + 1`,
    })
    .where(eq(tables.regionMigrations.id, row.id))
    .returning();

  if (regionState !== null) {
    await tx
      .update(tables.regions)
      .set({ actualState: regionState, updatedAt: new Date(nowMs) })
      .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, row.regionId)));
  }

  await appendMigrationEvent(tx, {
    tenantId: input.tenantId,
    regionId: row.regionId,
    migrationId: row.id,
    eventType: REGION_EVENTS.migrationStageChanged,
    data: {
      from_stage: from,
      to_stage: input.toStage,
      ...(input.failureReason === undefined ? {} : { failure_reason: input.failureReason }),
    },
    nowMs,
    principalId: input.actor,
  });

  if (input.toStage === 'transferring') {
    await appendMigrationEvent(tx, {
      tenantId: input.tenantId,
      regionId: row.regionId,
      migrationId: row.id,
      eventType: REGION_EVENTS.migrationStarted,
      data: { to_node_id: row.toNodeId },
      nowMs,
      principalId: input.actor,
    });
  }

  const outcomeEvent =
    input.toStage === 'completed'
      ? REGION_EVENTS.migrationCompleted
      : input.toStage === 'cancelled'
        ? REGION_EVENTS.migrationCancelled
        : input.toStage === 'rolling_back'
          ? REGION_EVENTS.migrationRolledBack
          : input.toStage === 'manual_recovery'
            ? REGION_EVENTS.migrationFailed
            : null;
  if (outcomeEvent !== null) {
    await appendMigrationEvent(tx, {
      tenantId: input.tenantId,
      regionId: row.regionId,
      migrationId: row.id,
      eventType: outcomeEvent,
      data: {
        stage: input.toStage,
        ...(input.failureReason === undefined ? {} : { failure_reason: input.failureReason }),
      },
      nowMs,
      principalId: input.actor,
    });
  }

  return toView(updated!);
}

/** List migrations for a region, newest first; without a region, for the tenant. */
export async function listMigrations(
  db: Db,
  tenantId: string,
  regionId?: string,
): Promise<readonly MigrationView[]> {
  const rows = await db
    .select()
    .from(tables.regionMigrations)
    .where(
      regionId === undefined
        ? eq(tables.regionMigrations.tenantId, tenantId)
        : and(
            eq(tables.regionMigrations.tenantId, tenantId),
            eq(tables.regionMigrations.regionId, regionId),
          ),
    )
    .orderBy(desc(tables.regionMigrations.requestedAt));
  return rows.map(toView);
}

export async function getMigration(
  db: Db,
  tenantId: string,
  migrationId: string,
): Promise<MigrationView | null> {
  const rows = await db
    .select()
    .from(tables.regionMigrations)
    .where(
      and(
        eq(tables.regionMigrations.tenantId, tenantId),
        eq(tables.regionMigrations.id, migrationId),
      ),
    )
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}
