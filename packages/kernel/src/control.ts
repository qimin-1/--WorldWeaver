/**
 * Global and scoped stop controls (WH-SPEC-001 §4.10, §47.10; acceptance UI-06).
 *
 * The user's ability to stop the world is the highest-priority control in the system, so it
 * is implemented as data, not as a cached flag:
 *
 *  - the stop state lives in `global_controls` (one row per tenant), so a process restart
 *    cannot silently resume work;
 *  - every gate (`assertMayStartWork`) reads it, and the read is cheap enough to do on every
 *    dispatch — the spec requires the stop to work under load and during animation, so it
 *    must never depend on an in-memory copy that a long model call could block;
 *  - stopping is immediate for *new* work. Work already executing is drained according to
 *    its capability's safe-cancel rules, and that is recorded rather than assumed
 *    (§47.10: 正在执行的写操作按能力安全取消或对账).
 *
 * What this module deliberately does NOT do: cancel in-flight tool calls. That belongs to
 * the executor, which knows the capability's cancellation semantics. Here we own the
 * decision and the audit trail.
 */

import { and, eq } from 'drizzle-orm';

import { newId, ProtocolError, type EventEnvelope } from '@world-harness/protocol';
import type { Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

/** Why work may be refused. Surfaced to the model as a refusal, never as a retry hint. */
export type StopScope = 'global' | 'region' | 'agent';

export interface StopState {
  readonly stopped: boolean;
  readonly stoppedAt: string | null;
  readonly stoppedBy: string | null;
  readonly reason: string | null;
}

const NOT_STOPPED: StopState = {
  stopped: false,
  stoppedAt: null,
  stoppedBy: null,
  reason: null,
};

/** Read the tenant's global stop state. A missing row means "not stopped". */
export async function readGlobalStop(tx: Tx, tenantId: string): Promise<StopState> {
  const rows = await tx
    .select({
      stopped: tables.globalControls.stopped,
      stoppedAt: tables.globalControls.stoppedAt,
      stoppedBy: tables.globalControls.stoppedBy,
      reason: tables.globalControls.reason,
    })
    .from(tables.globalControls)
    .where(eq(tables.globalControls.tenantId, tenantId))
    .limit(1);

  const row = rows[0];
  if (row === undefined || !row.stopped) return NOT_STOPPED;
  return {
    stopped: true,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    stoppedBy: row.stoppedBy,
    reason: row.reason,
  };
}

export interface StopWorldInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly reason: string;
  readonly occurredAt: string;
}

/**
 * Stop the world: refuse new tasks, new model steps and new tool dispatches.
 *
 * Idempotent — pressing stop twice does not create two stop events, because the second call
 * sees `stopped = true` and returns early. That matters: a duplicate stop event would make
 * the audit trail claim two interventions where there was one.
 *
 * @returns the event that was appended, or `null` when it was already stopped.
 */
export async function stopWorld(
  tx: Tx,
  appendEvent: (data: Record<string, unknown>) => Promise<EventEnvelope>,
  input: StopWorldInput,
): Promise<EventEnvelope | null> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a global stop must record a reason');
  }

  const current = await readGlobalStop(tx, input.tenantId);
  if (current.stopped) return null;

  const now = new Date(input.occurredAt);
  await tx
    .insert(tables.globalControls)
    .values({
      tenantId: input.tenantId,
      stopped: true,
      stoppedAt: now,
      stoppedBy: input.principalId,
      reason: input.reason,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: tables.globalControls.tenantId,
      set: {
        stopped: true,
        stoppedAt: now,
        stoppedBy: input.principalId,
        reason: input.reason,
        updatedAt: now,
      },
    });

  await tx.insert(tables.userInterventions).values({
    id: newId(),
    tenantId: input.tenantId,
    principalId: input.principalId,
    kind: 'global_stop',
    targetType: null,
    targetId: null,
    reason: input.reason,
    payload: {},
    occurredAt: now,
  });

  return appendEvent({
    stopped_by: input.principalId,
    reason: input.reason,
    stopped_at: input.occurredAt,
  });
}

/**
 * Resume the world.
 *
 * The spec is explicit (§47.10): resuming requires an explicit user action and must NOT
 * automatically replay every expired task. That is enforced by not touching task states
 * here — resuming only reopens the gate; the queue is drained by the scheduler, which
 * re-validates each task's deadlines before running it.
 */
export async function resumeWorld(
  tx: Tx,
  appendEvent: (data: Record<string, unknown>) => Promise<EventEnvelope>,
  input: StopWorldInput,
): Promise<EventEnvelope | null> {
  const current = await readGlobalStop(tx, input.tenantId);
  if (!current.stopped) return null;

  const now = new Date(input.occurredAt);
  await tx
    .update(tables.globalControls)
    .set({
      stopped: false,
      stoppedAt: null,
      stoppedBy: null,
      reason: null,
      updatedAt: now,
    })
    .where(eq(tables.globalControls.tenantId, input.tenantId));

  await tx.insert(tables.userInterventions).values({
    id: newId(),
    tenantId: input.tenantId,
    principalId: input.principalId,
    kind: 'global_resume',
    targetType: null,
    targetId: null,
    reason: input.reason,
    payload: {},
    occurredAt: now,
  });

  return appendEvent({
    resumed_by: input.principalId,
    reason: input.reason,
    resumed_at: input.occurredAt,
  });
}

/**
 * The gate every dispatch path must call before starting new work.
 *
 * Deliberately throws a non-retryable denial: telling a caller to "retry" a global stop
 * would invite a busy-loop against a control the user just pulled.
 */
export async function assertMayStartWork(
  tx: Tx,
  tenantId: string,
  context: { agentInstanceId?: string; regionId?: string } = {},
): Promise<void> {
  const state = await readGlobalStop(tx, tenantId);
  if (state.stopped) {
    throw new ProtocolError('PERMISSION_DENIED', 'the world is stopped by the user', {
      details: {
        scope: 'global',
        stopped_by: state.stoppedBy,
        stopped_at: state.stoppedAt,
        reason: state.reason,
        ...(context.agentInstanceId === undefined
          ? {}
          : { agent_instance_id: context.agentInstanceId }),
        ...(context.regionId === undefined ? {} : { region_id: context.regionId }),
      },
      safeToExpose: true,
    });
  }
}

/**
 * Whether a specific agent or region is paused.
 *
 * Pausing an agent keeps its state but stops new steps (§8.3); pausing a region stops new
 * production tasks while allowing in-flight work to drain (§10.2 `paused`/`draining`).
 */
export async function isAgentPaused(
  tx: Tx,
  tenantId: string,
  agentInstanceId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ status: tables.agentInstances.status })
    .from(tables.agentInstances)
    .where(
      and(
        eq(tables.agentInstances.tenantId, tenantId),
        eq(tables.agentInstances.id, agentInstanceId),
      ),
    )
    .limit(1);
  return rows[0]?.status === 'paused';
}

export async function isRegionAcceptingWork(
  tx: Tx,
  tenantId: string,
  regionId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ state: tables.regions.actualState })
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, tenantId), eq(tables.regions.id, regionId)))
    .limit(1);
  const state = rows[0]?.state;
  // Only `active` and an explicitly tolerated `degraded` accept production work (§10.2).
  return state === 'active' || state === 'degraded';
}
