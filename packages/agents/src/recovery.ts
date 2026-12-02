/**
 * Agent crash recovery (WH-SPEC-001 §8.3; acceptance AG-07).
 *
 * A crash is not "the process said it failed" — a crashed process says nothing. The signal is a
 * heartbeat that stopped while the instance still claims to be doing work. Detection and recovery
 * are separate calls for a reason: an operator must be able to see the stalled list before
 * anything is stopped, and recovery must refuse to kill an agent that is merely slow.
 *
 * Recovery deliberately does **not** resume the interrupted step. The tool lease, presence
 * session and approval that step held may all have expired, so the agent comes back as `idle`
 * with no task bound; the task is retried through the normal path, which re-authorises everything.
 * That is the same rule pause/resume follows (§8.3) and it is what keeps a crash from silently
 * reusing stale authority.
 */

import { and, eq, inArray } from 'drizzle-orm';

import { AGENT_EVENTS, ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

import { assertTransition, type AgentStatus } from './definition.js';

/** Statuses that imply a live process which must keep heartbeating. */
const LIVE_STATUSES: readonly AgentStatus[] = [
  'activating',
  'queued',
  'reasoning',
  'waiting_tool',
  'executing',
  'verifying',
];

export interface CrashedAgent {
  readonly id: string;
  readonly status: string;
  readonly lastHeartbeatAt: string | null;
  readonly currentStep: string | null;
  readonly staleForSeconds: number;
}

/**
 * Find agents whose heartbeat stopped while they claim to be working.
 *
 * An instance that never heartbeated is judged from `created_at`: one that has been "reasoning"
 * for longer than the timeout without a single heartbeat is exactly the crash this catches.
 */
export async function detectCrashedAgents(
  tx: Db | Tx,
  tenantId: string,
  options: { readonly nowMs?: number; readonly heartbeatTimeoutMs?: number } = {},
): Promise<readonly CrashedAgent[]> {
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.heartbeatTimeoutMs ?? 120_000;

  const rows = await tx
    .select({
      id: tables.agentInstances.id,
      status: tables.agentInstances.status,
      lastHeartbeatAt: tables.agentInstances.lastHeartbeatAt,
      createdAt: tables.agentInstances.createdAt,
      currentStep: tables.agentInstances.currentStep,
    })
    .from(tables.agentInstances)
    .where(
      and(
        eq(tables.agentInstances.tenantId, tenantId),
        inArray(tables.agentInstances.status, [...LIVE_STATUSES]),
      ),
    );

  const crashed: CrashedAgent[] = [];
  for (const row of rows) {
    const reference = row.lastHeartbeatAt ?? row.createdAt;
    const staleMs = nowMs - reference.getTime();
    if (staleMs <= timeoutMs) continue;
    crashed.push({
      id: row.id,
      status: row.status,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
      currentStep: row.currentStep,
      staleForSeconds: Math.floor(staleMs / 1000),
    });
  }
  return crashed;
}

export interface RecoverInput {
  readonly tenantId: string;
  readonly instanceId: string;
  readonly operatorId: string;
  readonly nowMs: number;
  /** Must match the detection threshold; recovery re-checks rather than trusting the caller. */
  readonly heartbeatTimeoutMs?: number;
  readonly reason: string;
}

export interface RecoverResult {
  readonly instanceId: string;
  readonly recovered: true;
  readonly fromStatus: AgentStatus;
  readonly staleForSeconds: number;
  /** The task that was bound is reported, not resumed: retry re-authorises it. */
  readonly releasedTaskId: string | null;
}

export async function recoverCrashedAgent(tx: Tx, input: RecoverInput): Promise<RecoverResult> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a recovery must record a reason');
  }
  const timeoutMs = input.heartbeatTimeoutMs ?? 120_000;

  const [instance] = await tx
    .select()
    .from(tables.agentInstances)
    .where(
      and(
        eq(tables.agentInstances.tenantId, input.tenantId),
        eq(tables.agentInstances.id, input.instanceId),
      ),
    )
    .for('update');

  if (instance === undefined) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `agent instance ${input.instanceId} does not exist`,
    );
  }

  const status = instance.status as AgentStatus;
  if (!LIVE_STATUSES.includes(status)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `instance is ${status}; there is nothing to recover`,
      {
        details: { status },
      },
    );
  }

  // Re-check liveness inside the transaction that will act on it. A heartbeat that arrived
  // between detection and recovery must win; otherwise the operator kills a healthy agent.
  const reference = instance.lastHeartbeatAt ?? instance.createdAt;
  const staleMs = input.nowMs - reference.getTime();
  if (staleMs <= timeoutMs) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'the agent heartbeated recently; refusing to recover a live instance',
      { details: { stale_for_seconds: Math.floor(staleMs / 1000) } },
    );
  }

  assertTransition(status, 'failed');
  const store = new EventStore(tx);

  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'agent-supervisor' },
      subject: { kind: 'agent_instance', id: input.instanceId },
      agent_instance_id: input.instanceId,
      principal_id: input.operatorId,
      sensitivity: 'internal',
      event_type: AGENT_EVENTS.crashed,
      data: {
        from_status: status,
        last_heartbeat_at: instance.lastHeartbeatAt?.toISOString() ?? null,
        stale_for_seconds: Math.floor(staleMs / 1000),
        current_task_id: instance.currentTaskId,
        current_step: instance.currentStep,
        reason: input.reason,
        operator_id: input.operatorId,
      },
    },
    newId(),
  );

  await tx
    .update(tables.agentInstances)
    .set({
      status: 'failed',
      currentStep: null,
      currentTaskId: null,
      currentRegionId: null,
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.agentInstances.id, input.instanceId));

  // failed → activating → idle, the same two-step wake a sleeping agent uses, so the UI can show
  // "recovering" rather than an instantaneous jump. The pinned definition version is untouched.
  assertTransition('failed', 'activating');
  await tx
    .update(tables.agentInstances)
    .set({ status: 'activating', updatedAt: new Date(input.nowMs) })
    .where(eq(tables.agentInstances.id, input.instanceId));

  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs + 1).toISOString(),
      received_at: new Date(input.nowMs + 1).toISOString(),
      source: { kind: 'system', id: 'agent-supervisor' },
      subject: { kind: 'agent_instance', id: input.instanceId },
      agent_instance_id: input.instanceId,
      principal_id: input.operatorId,
      sensitivity: 'internal',
      event_type: AGENT_EVENTS.statusChanged,
      data: { from_status: 'failed', to_status: 'activating', reason: input.reason },
    },
    newId(),
  );

  assertTransition('activating', 'idle');
  await tx
    .update(tables.agentInstances)
    .set({
      status: 'idle',
      currentStep: null,
      lastHeartbeatAt: new Date(input.nowMs + 1),
      lastProgressAt: new Date(input.nowMs + 1),
      updatedAt: new Date(input.nowMs + 1),
    })
    .where(eq(tables.agentInstances.id, input.instanceId));

  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs + 2).toISOString(),
      received_at: new Date(input.nowMs + 2).toISOString(),
      source: { kind: 'system', id: 'agent-supervisor' },
      subject: { kind: 'agent_instance', id: input.instanceId },
      agent_instance_id: input.instanceId,
      principal_id: input.operatorId,
      sensitivity: 'internal',
      event_type: 'agent.activated',
      data: { reason: 'recovered after crash', operator_id: input.operatorId },
    },
    newId(),
  );

  return {
    instanceId: input.instanceId,
    recovered: true,
    fromStatus: status,
    staleForSeconds: Math.floor(staleMs / 1000),
    releasedTaskId: instance.currentTaskId,
  };
}
