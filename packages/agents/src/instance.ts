/**
 * Agent instance runtime (WH-SPEC-001 §8.3, §8.4, §35.3).
 *
 * An instance is the stateful half of an agent: it holds the pinned definition version, the
 * current task, the current region, and the liveness/progress timestamps. All mutations go
 * through the state machine in `definition.ts` and append an event, so the audit trail and
 * the row can never disagree (§30.1: 禁止先更新数据库再尝试追加事件).
 *
 * Two behaviours deserve their own explanation:
 *
 *  - **Sleep (§8.4).** An NPC with nothing to do must cost nothing. Sleeping clears the
 *    in-memory resources but keeps the definition and recent conversation; activation
 *    rebuilds the minimum context. The spec is emphatic that an idle NPC must not keep
 *    calling a model.
 *  - **Pause (§8.3).** A paused agent keeps its state but accepts no new work. Resume puts
 *    it back in `idle`, not back into the step it was in, because that step's lease and
 *    authorization may have expired while it was paused.
 */

import { and, eq } from 'drizzle-orm';

import { newId, ProtocolError } from '@world-harness/protocol';
import type { Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

import { assertTransition, type AgentStatus } from './definition.js';

/**
 * How the runtime records a fact.
 *
 * Takes the event type explicitly so the caller can bind one real `EventStore.append`
 * (which needs a type) without the runtime hard-coding which store it talks to. The
 * envelope is not returned because the runtime never reads it back.
 */
export type EventAppender = (eventType: string, data: Record<string, unknown>) => Promise<unknown>;

export interface AgentInstanceRow {
  readonly id: string;
  readonly tenantId: string;
  readonly agentDefinitionId: string;
  readonly definitionVersion: number;
  readonly status: AgentStatus;
  readonly currentTaskId: string | null;
  readonly currentRegionId: string | null;
}

export interface CreateInstanceInput {
  readonly tenantId: string;
  readonly agentDefinitionId: string;
  readonly definitionVersion: number;
  readonly initialStatus?: 'draft' | 'idle';
}

/**
 * Create an instance pinned to a definition version.
 *
 * The pin is copied onto the row, not looked up later: editing the definition afterwards
 * must not mutate the identity of an instance already running (§8.1).
 */
export async function createInstance(
  tx: Tx,
  appendEvent: EventAppender,
  input: CreateInstanceInput,
): Promise<AgentInstanceRow> {
  const versionRows = await tx
    .select({ role: tables.agentDefinitionVersions.role })
    .from(tables.agentDefinitionVersions)
    .where(
      and(
        eq(tables.agentDefinitionVersions.tenantId, input.tenantId),
        eq(tables.agentDefinitionVersions.agentDefinitionId, input.agentDefinitionId),
        eq(tables.agentDefinitionVersions.versionNo, input.definitionVersion),
      ),
    )
    .limit(1);

  if (versionRows.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'definition version does not exist', {
      details: {
        agent_definition_id: input.agentDefinitionId,
        version: input.definitionVersion,
      },
    });
  }

  const id = newId();
  const status = input.initialStatus ?? 'idle';
  const now = new Date();

  await tx.insert(tables.agentInstances).values({
    id,
    tenantId: input.tenantId,
    agentDefinitionId: input.agentDefinitionId,
    definitionVersion: input.definitionVersion,
    status,
    currentTaskId: null,
    currentRegionId: null,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    currentStep: null,
    createdAt: now,
    updatedAt: now,
  });

  await appendEvent('agent.instance_created', {
    agent_instance_id: id,
    agent_definition_id: input.agentDefinitionId,
    definition_version: input.definitionVersion,
    initial_status: status,
  });

  return {
    id,
    tenantId: input.tenantId,
    agentDefinitionId: input.agentDefinitionId,
    definitionVersion: input.definitionVersion,
    status,
    currentTaskId: null,
    currentRegionId: null,
  };
}

async function loadInstance(
  tx: Tx,
  tenantId: string,
  instanceId: string,
): Promise<{
  status: AgentStatus;
  currentTaskId: string | null;
  currentRegionId: string | null;
  definitionVersion: number;
  agentDefinitionId: string;
}> {
  const rows = await tx
    .select({
      status: tables.agentInstances.status,
      currentTaskId: tables.agentInstances.currentTaskId,
      currentRegionId: tables.agentInstances.currentRegionId,
      definitionVersion: tables.agentInstances.definitionVersion,
      agentDefinitionId: tables.agentInstances.agentDefinitionId,
    })
    .from(tables.agentInstances)
    .where(
      and(eq(tables.agentInstances.tenantId, tenantId), eq(tables.agentInstances.id, instanceId)),
    )
    .for('update');

  const row = rows[0];
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `agent instance ${instanceId} does not exist`);
  }
  return { ...row, status: row.status as AgentStatus };
}

/** Shared transition body: validate, update, append. Used by every mutator below. */
async function transition(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  to: AgentStatus,
  patch: {
    currentTaskId?: string | null;
    currentRegionId?: string | null;
    currentStep?: string | null;
    bumpProgress?: boolean;
  },
  eventType: string,
  extra: Record<string, unknown> = {},
): Promise<AgentInstanceRow> {
  const current = await loadInstance(tx, tenantId, instanceId);
  assertTransition(current.status, to);

  const now = new Date();
  const values: Record<string, unknown> = { status: to, updatedAt: now };
  if (patch.currentTaskId !== undefined) values['currentTaskId'] = patch.currentTaskId;
  if (patch.currentRegionId !== undefined) values['currentRegionId'] = patch.currentRegionId;
  if (patch.currentStep !== undefined) values['currentStep'] = patch.currentStep;
  // Heartbeats prove liveness; progress is separate (§8.3). A transition that changes what
  // the agent is doing IS progress; a heartbeat is not.
  if (patch.bumpProgress === true) values['lastProgressAt'] = now;

  await tx
    .update(tables.agentInstances)
    .set(values as never)
    .where(
      and(eq(tables.agentInstances.tenantId, tenantId), eq(tables.agentInstances.id, instanceId)),
    );

  await appendEvent(eventType, {
    agent_instance_id: instanceId,
    from_status: current.status,
    to_status: to,
    definition_version: current.definitionVersion,
    ...extra,
  });

  return {
    id: instanceId,
    tenantId,
    agentDefinitionId: current.agentDefinitionId,
    definitionVersion: current.definitionVersion,
    status: to,
    currentTaskId: patch.currentTaskId !== undefined ? patch.currentTaskId : current.currentTaskId,
    currentRegionId:
      patch.currentRegionId !== undefined ? patch.currentRegionId : current.currentRegionId,
  };
}

/** An NPC or idle agent goes to sleep; no model calls happen while asleep (§8.4). */
export async function sleepInstance(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  reason: string,
): Promise<AgentInstanceRow> {
  const current = await loadInstance(tx, tenantId, instanceId);
  if (current.status === 'executing' || current.status === 'waiting_tool') {
    // Sleeping mid-execution would orphan a tool lease (§10.5). Refuse instead.
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'cannot sleep while a tool call is in flight; finish or cancel it first',
      { details: { status: current.status } },
    );
  }
  return transition(
    tx,
    appendEvent,
    tenantId,
    instanceId,
    'sleeping',
    { currentStep: null },
    'agent.sleeping',
    { reason },
  );
}

/** Wake a sleeping agent. It lands in `idle`, ready for work, not mid-step (§8.4). */
export async function activateInstance(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  reason: string,
): Promise<AgentInstanceRow> {
  // Two-step: sleeping → activating → idle, matching the documented state machine so the UI
  // can show "waking up" rather than an instantaneous jump.
  await transition(
    tx,
    appendEvent,
    tenantId,
    instanceId,
    'activating',
    {},
    'agent.status_changed',
    { reason },
  );
  return transition(
    tx,
    appendEvent,
    tenantId,
    instanceId,
    'idle',
    { currentStep: null, bumpProgress: true },
    'agent.activated',
    { reason },
  );
}

/** Pause: keep state, accept no new work (§8.3). */
export async function pauseInstance(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  operatorId: string,
  reason: string,
): Promise<AgentInstanceRow> {
  return transition(tx, appendEvent, tenantId, instanceId, 'paused', {}, 'agent.paused', {
    operator_id: operatorId,
    reason,
  });
}

/**
 * Resume: back to `idle`, not to the interrupted step.
 *
 * The interrupted step's presence session or lease may have expired while paused; silently
 * resuming into it would attempt work with stale authority (§10.5).
 */
export async function resumeInstance(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  operatorId: string,
): Promise<AgentInstanceRow> {
  return transition(
    tx,
    appendEvent,
    tenantId,
    instanceId,
    'idle',
    { bumpProgress: true },
    'agent.status_changed',
    { operator_id: operatorId, reason: 'resumed by operator' },
  );
}

/** Terminal: the instance will not run again; history stays queryable (§8.3). */
export async function terminateInstance(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  finalStatus: 'terminated' | 'failed',
  detail: Record<string, unknown>,
): Promise<AgentInstanceRow> {
  return transition(
    tx,
    appendEvent,
    tenantId,
    instanceId,
    finalStatus,
    { currentStep: null },
    finalStatus === 'failed' ? 'agent.status_changed' : 'agent.terminated',
    detail,
  );
}

/**
 * Record a heartbeat.
 *
 * Deliberately does NOT touch `last_progress_at`: a process that is alive but stuck must
 * show as stalled, and conflating the two is exactly what §8.3 forbids. `last_heartbeat_at`
 * also updates a row on every call, which is cheap and bounded.
 */
export async function recordHeartbeat(
  tx: Tx,
  tenantId: string,
  instanceId: string,
  currentStep: string | null,
): Promise<void> {
  await tx
    .update(tables.agentInstances)
    .set({ lastHeartbeatAt: new Date(), currentStep })
    .where(
      and(eq(tables.agentInstances.tenantId, tenantId), eq(tables.agentInstances.id, instanceId)),
    );
}

/** Mark genuine progress (a step completed, a tool returned) — not a heartbeat. */
export async function recordProgress(
  tx: Tx,
  appendEvent: EventAppender,
  tenantId: string,
  instanceId: string,
  step: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await tx
    .update(tables.agentInstances)
    .set({ lastProgressAt: new Date(), currentStep: step, updatedAt: new Date() })
    .where(
      and(eq(tables.agentInstances.tenantId, tenantId), eq(tables.agentInstances.id, instanceId)),
    );

  await appendEvent('agent.heartbeat', {
    agent_instance_id: instanceId,
    step,
    ...detail,
  });
}

export interface StalledAgent {
  readonly id: string;
  readonly status: string;
  readonly lastHeartbeatAt: string | null;
  readonly lastProgressAt: string | null;
  readonly currentStep: string | null;
}

/**
 * Find agents that look stalled: alive (recent heartbeat or not) but no progress for a while.
 *
 * Returns them rather than changing them: the spec says the UI must SHOW "possibly stalled"
 * (§26.4), and a supervisor decides what to do. Auto-terminating a slow-but-working agent
 * would be worse than showing a warning.
 */
export async function findStalledAgents(
  tx: Tx,
  tenantId: string,
  stalledAfterSeconds = 300,
): Promise<readonly StalledAgent[]> {
  const cutoff = new Date(Date.now() - stalledAfterSeconds * 1000);

  const rows = await tx
    .select({
      id: tables.agentInstances.id,
      status: tables.agentInstances.status,
      lastHeartbeatAt: tables.agentInstances.lastHeartbeatAt,
      lastProgressAt: tables.agentInstances.lastProgressAt,
      currentStep: tables.agentInstances.currentStep,
    })
    .from(tables.agentInstances)
    .where(
      and(
        eq(tables.agentInstances.tenantId, tenantId),
        // Only statuses where "no progress" means something is wrong.
        eq(tables.agentInstances.status, 'reasoning'),
      ),
    );

  return rows
    .filter((row) => {
      const lastProgress = row.lastProgressAt ?? row.lastHeartbeatAt;
      return lastProgress !== null && lastProgress < cutoff;
    })
    .map((row) => ({
      id: row.id,
      status: row.status,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
      lastProgressAt: row.lastProgressAt?.toISOString() ?? null,
      currentStep: row.currentStep,
    }));
}
