/**
 * Region drain and retirement (WH-SPEC-001 §35.13, §49.15; acceptance RG-09).
 *
 * Draining is a state, not an action. The gate that already exists (`isRegionAcceptingWork`) only
 * says "active or degraded accept work"; this module moves a region *out* of those states and then
 * refuses to finish the job while anything can still change.
 *
 * The order matters and is enforced:
 *
 *   1. `beginDrain` sets actual_state = `draining` — new work is refused from that moment.
 *   2. The operator cancels or finishes the tasks; the drain report says how many remain and which.
 *   3. `completeDrain` refuses while an agent is still inside (an `active` session), a deployment
 *      is still live, or a task is not terminal. Suspended sessions do not block: they are
 *      already stopped, and retirement revokes them.
 *   4. Retirement keeps the rows: sessions are revoked (not deleted), deployments stopped, the
 *      region and its versions stay for audit. Exit-plan data handling is the operator's separate,
 *      auditable step (§49.15), so nothing here destroys data.
 */

import { and, count, eq, inArray, sql } from 'drizzle-orm';

import { REGION_EVENTS, ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

/** Deployment states that mean "something is still up" and therefore block retirement. */
const LIVE_DEPLOYMENT_STATUSES = ['pending', 'provisioning', 'running', 'degraded'] as const;

/** Deployment states retirement clears: live ones are refused earlier, `draining` is expected. */
const STOPPABLE_DEPLOYMENT_STATUSES = [...LIVE_DEPLOYMENT_STATUSES, 'draining'] as const;

const OPEN_TASK_PREDICATE = sql`${tables.tasks.status} not in ('succeeded','failed','cancelled','partially_succeeded')`;

export interface DrainReport {
  readonly region_id: string;
  readonly state: string;
  readonly active_sessions: number;
  readonly suspended_sessions: number;
  readonly live_deployments: number;
  readonly open_tasks: number;
  readonly open_task_ids: readonly string[];
  readonly drained: boolean;
}

async function appendRegionEvent(
  tx: Tx,
  input: {
    tenantId: string;
    regionId: string;
    eventType: string;
    data: Record<string, unknown>;
    nowMs: number;
    principalId?: string;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'region-drain' },
      subject: { kind: 'region', id: input.regionId },
      region_id: input.regionId,
      sensitivity: 'internal',
      ...(input.principalId === undefined ? {} : { principal_id: input.principalId }),
      event_type: input.eventType,
      data: input.data,
    },
    newId(),
  );
}

/**
 * Start draining.
 *
 * Idempotent: a second call on a draining region returns the same state without a duplicate event.
 */
export async function beginDrain(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly regionId: string;
    readonly requestedBy: string;
    readonly reason: string;
    readonly nowMs: number;
  },
): Promise<{ readonly changed: boolean; readonly state: string }> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a drain must record a reason');
  }

  const [region] = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .for('update');

  if (region === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such region');
  if (region.actualState === 'retired') {
    throw new ProtocolError('VALIDATION_FAILED', 'this region is already retired');
  }
  if (region.actualState === 'draining') {
    return { changed: false, state: 'draining' };
  }

  await tx
    .update(tables.regions)
    .set({
      // Both states move: the desired state stops the scheduler from queueing, the actual state
      // tells every reader why it stopped.
      desiredState: 'paused',
      actualState: 'draining',
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.regions.id, input.regionId));

  await appendRegionEvent(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    eventType: REGION_EVENTS.drainStarted,
    data: { reason: input.reason, requested_by: input.requestedBy, from: region.actualState },
    nowMs: input.nowMs,
    principalId: input.requestedBy,
  });

  return { changed: true, state: 'draining' };
}

/** What is still inside the region, and which tasks the operator still has to deal with. */
export async function drainStatus(
  db: Db | Tx,
  input: { readonly tenantId: string; readonly regionId: string; readonly nowMs: number },
): Promise<DrainReport> {
  const [region] = await db
    .select({ state: tables.regions.actualState })
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)));

  if (region === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such region');

  const sessionRows = await db
    .select({ status: tables.presenceSessions.status, taskId: tables.presenceSessions.taskId })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, input.tenantId),
        eq(tables.presenceSessions.regionId, input.regionId),
        inArray(tables.presenceSessions.status, ['active', 'suspended']),
      ),
    );

  const [deploymentRow] = await db
    .select({ total: count() })
    .from(tables.regionDeployments)
    .where(
      and(
        eq(tables.regionDeployments.tenantId, input.tenantId),
        eq(tables.regionDeployments.regionId, input.regionId),
        inArray(tables.regionDeployments.status, [...LIVE_DEPLOYMENT_STATUSES]),
      ),
    );

  // A task is "open" for the drain if it is not terminal and has a session here.
  const taskIds = [...new Set(sessionRows.map((row) => row.taskId))];
  const openRows =
    taskIds.length === 0
      ? []
      : await db
          .select({ id: tables.tasks.id })
          .from(tables.tasks)
          .where(
            and(
              eq(tables.tasks.tenantId, input.tenantId),
              inArray(tables.tasks.id, taskIds),
              OPEN_TASK_PREDICATE,
            ),
          );

  const activeSessions = sessionRows.filter((row) => row.status === 'active').length;
  const suspendedSessions = sessionRows.filter((row) => row.status === 'suspended').length;
  const liveDeployments = Number(deploymentRow?.total ?? 0);

  return {
    region_id: input.regionId,
    state: region.state,
    active_sessions: activeSessions,
    suspended_sessions: suspendedSessions,
    live_deployments: liveDeployments,
    open_tasks: openRows.length,
    open_task_ids: openRows.map((row) => row.id),
    drained:
      region.state === 'retired' &&
      activeSessions === 0 &&
      suspendedSessions === 0 &&
      liveDeployments === 0 &&
      openRows.length === 0,
  };
}

/**
 * Finish the drain.
 *
 * Refuses while anything can still change: an agent inside, a deployment up, or a task that has
 * not reached a terminal state. A retired region with a running deployment is a lie the world map
 * would show as a working region with no owner — and a retired region with a live task would drop
 * its side effects on the floor.
 */
export async function completeDrain(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly regionId: string;
    readonly requestedBy: string;
    readonly nowMs: number;
  },
): Promise<DrainReport> {
  const [region] = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .for('update');

  if (region === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such region');
  if (region.actualState !== 'draining') {
    throw new ProtocolError('VALIDATION_FAILED', `region is ${region.actualState}, not draining`);
  }

  const report = await drainStatus(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    nowMs: input.nowMs,
  });

  if (report.active_sessions > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'agents are still inside the region', {
      details: { active_sessions: report.active_sessions },
    });
  }
  if (report.live_deployments > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'deployments are still live', {
      details: { live_deployments: report.live_deployments },
    });
  }
  if (report.open_tasks > 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'tasks have not reached a terminal state; cancel or finish them first',
      { details: { open_task_ids: report.open_task_ids } },
    );
  }

  // Deployments that already began their own drain are finalized here; live ones were refused.
  const stopped = await tx
    .update(tables.regionDeployments)
    .set({ status: 'stopped', stoppedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(
      and(
        eq(tables.regionDeployments.tenantId, input.tenantId),
        eq(tables.regionDeployments.regionId, input.regionId),
        inArray(tables.regionDeployments.status, [...STOPPABLE_DEPLOYMENT_STATUSES]),
      ),
    )
    .returning({ id: tables.regionDeployments.id });

  // Revoke every session still open here. Suspended sessions are already stopped; pending ones
  // never started. Nothing is deleted — the rows are the history RG-09 asks us to keep.
  const revoked = await tx
    .update(tables.presenceSessions)
    .set({
      status: 'revoked',
      closedAt: new Date(input.nowMs),
      revocationReason: 'region retired',
      updatedAt: new Date(input.nowMs),
    })
    .where(
      and(
        eq(tables.presenceSessions.tenantId, input.tenantId),
        eq(tables.presenceSessions.regionId, input.regionId),
        inArray(tables.presenceSessions.status, ['active', 'suspended', 'pending']),
      ),
    )
    .returning({ id: tables.presenceSessions.id });

  await tx
    .update(tables.regions)
    .set({
      desiredState: 'retired',
      actualState: 'retired',
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.regions.id, input.regionId));

  await appendRegionEvent(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    eventType: REGION_EVENTS.retired,
    data: {
      requested_by: input.requestedBy,
      stopped_deployments: stopped.length,
      revoked_sessions: revoked.length,
    },
    nowMs: input.nowMs,
    principalId: input.requestedBy,
  });

  return drainStatus(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    nowMs: input.nowMs,
  });
}

/**
 * Reopen a region that was drained by mistake.
 *
 * Only from `draining` (a retired region needs a new version and a fresh approval, not a toggle).
 */
export async function cancelDrain(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly regionId: string;
    readonly requestedBy: string;
    readonly reason: string;
    readonly nowMs: number;
  },
): Promise<{ readonly state: string }> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'cancelling a drain must record a reason');
  }

  const [region] = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .for('update');

  if (region === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such region');
  if (region.actualState !== 'draining') {
    throw new ProtocolError('VALIDATION_FAILED', `region is ${region.actualState}, not draining`);
  }

  await tx
    .update(tables.regions)
    .set({ desiredState: 'active', actualState: 'active', updatedAt: new Date(input.nowMs) })
    .where(eq(tables.regions.id, input.regionId));

  await appendRegionEvent(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    eventType: REGION_EVENTS.active,
    data: { reason: input.reason, requested_by: input.requestedBy, from: 'draining' },
    nowMs: input.nowMs,
    principalId: input.requestedBy,
  });

  return { state: 'active' };
}
