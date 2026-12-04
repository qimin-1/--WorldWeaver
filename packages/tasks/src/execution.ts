/**
 * Task admission and execution records (WH-SPEC-001 §12.3, §12.6, §12.8, §29.3).
 *
 * The state machine in `task.ts` says which transitions are legal; this module is the
 * deterministic scheduler decision that precedes them:
 *
 *  - a global stop refuses admission;
 *  - a region must be accepting work and have a free worker slot;
 *  - every dependency must be terminal and successful;
 *  - an idle worker agent with a compatible role must exist;
 *  - only then does the task move `queued → dispatching`, with one attempt and the assigned
 *    agent/region recorded in the same transaction.
 *
 * A blocked decision is returned, not thrown: "no agent is available" is an operational fact the
 * caller must display, not a bug. Illegal state transitions still throw.
 *
 * This module does not execute the task. Starting, progress and completion are separate calls made
 * by the executor, so a crash between stages is visible as a stale `dispatching`/`running` task
 * rather than being hidden by one long in-memory function.
 */

import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import { newId, ProtocolError, TASK_EVENTS } from '@world-harness/protocol';
import { EventStore, tables, type Tx } from '@world-harness/events';

import { assertTaskTransition, isTerminal, type TaskStatus } from './task.js';

export interface AdmissionDecision {
  readonly admitted: boolean;
  readonly reason:
    | 'admitted'
    | 'global_stop'
    | 'no_region'
    | 'region_full'
    | 'dependency_unmet'
    | 'dependency_failed'
    | 'no_agent';
  readonly detail: string;
  readonly region_id?: string;
  readonly agent_instance_id?: string;
  readonly attempt_id?: string;
}

const DEFAULT_MAX_WORKERS = 2;
const RUNNING_STATUSES: readonly TaskStatus[] = [
  'dispatching',
  'running',
  'waiting_tool',
  'waiting_input',
  'verifying',
  'retry_wait',
];

async function appendTaskEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly nowMs: number;
    readonly agentInstanceId?: string;
    readonly attemptId?: string;
    readonly regionId?: string;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'task-scheduler' },
      subject: { kind: 'task', id: input.taskId },
      task_id: input.taskId,
      sensitivity: 'internal',
      ...(input.agentInstanceId === undefined ? {} : { agent_instance_id: input.agentInstanceId }),
      ...(input.attemptId === undefined ? {} : { attempt_id: input.attemptId }),
      ...(input.regionId === undefined ? {} : { region_id: input.regionId }),
      event_type: input.eventType,
      data: input.data,
    },
    newId(),
  );
}

/**
 * Pick the next queued task using priority plus a five-minute ageing step (§10.6).
 * `FOR UPDATE SKIP LOCKED` prevents two workers selecting the same row.
 */
export async function nextQueuedTaskId(
  tx: Tx,
  input: { readonly tenantId: string; readonly nowMs?: number },
): Promise<string | null> {
  const now = new Date(input.nowMs ?? Date.now());
  const rows = await tx
    .select({ id: tables.tasks.id })
    .from(tables.tasks)
    .where(
      and(
        eq(tables.tasks.tenantId, input.tenantId),
        inArray(tables.tasks.status, ['queued', 'retry_wait']),
      ),
    )
    .orderBy(
      sql`(${tables.tasks.priority} + floor(extract(epoch from (${now}::timestamptz - coalesce(${tables.tasks.queuedAt}, ${tables.tasks.createdAt}))) / 300)) desc`,
      asc(tables.tasks.queuedAt),
      asc(tables.tasks.id),
    )
    .limit(1)
    .for('update', { skipLocked: true });
  return rows[0]?.id ?? null;
}

/** Admit the next fair candidate; null means the queue is empty. */
export async function admitNextTask(
  tx: Tx,
  input: { readonly tenantId: string; readonly nowMs?: number },
): Promise<AdmissionDecision | null> {
  const taskId = await nextQueuedTaskId(tx, input);
  return taskId === null ? null : admitTask(tx, { ...input, taskId });
}

/** Admit one queued task, or explain deterministically why it cannot start. */
export async function admitTask(
  tx: Tx,
  input: { readonly tenantId: string; readonly taskId: string; readonly nowMs?: number },
): Promise<AdmissionDecision> {
  const nowMs = input.nowMs ?? Date.now();

  const rows = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');
  const task = rows[0];
  if (task === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'task does not exist');
  }
  if (task.status !== 'queued' && task.status !== 'retry_wait') {
    throw new ProtocolError('VALIDATION_FAILED', `task is ${task.status}, not queued`);
  }

  const controls = await tx
    .select({ stopped: tables.globalControls.stopped })
    .from(tables.globalControls)
    .where(eq(tables.globalControls.tenantId, input.tenantId))
    .limit(1);
  if (controls[0]?.stopped === true) {
    return {
      admitted: false,
      reason: 'global_stop',
      detail: 'the world is stopped; no task may be dispatched',
    };
  }

  // Dependencies: every parent must be terminal and successful.
  const dependencies = await tx
    .select({ dependsOnTaskId: tables.taskDependencies.dependsOnTaskId })
    .from(tables.taskDependencies)
    .where(
      and(
        eq(tables.taskDependencies.tenantId, input.tenantId),
        eq(tables.taskDependencies.taskId, input.taskId),
      ),
    );
  if (dependencies.length > 0) {
    const parentIds = dependencies.map((row) => row.dependsOnTaskId);
    const parents = await tx
      .select({ id: tables.tasks.id, status: tables.tasks.status })
      .from(tables.tasks)
      .where(and(eq(tables.tasks.tenantId, input.tenantId), inArray(tables.tasks.id, parentIds)));
    const missing = parents.find(
      (parent) => parent.status !== 'succeeded' && parent.status !== 'partially_succeeded',
    );
    if (missing !== undefined) {
      const failed = isTerminal(missing.status as TaskStatus) && missing.status !== 'succeeded';
      return {
        admitted: false,
        reason: failed ? 'dependency_failed' : 'dependency_unmet',
        detail: `dependency ${missing.id} is ${missing.status}`,
      };
    }
  }

  const allowedRegions = Array.isArray(task.allowedRegions)
    ? (task.allowedRegions as string[])
    : [];
  if (allowedRegions.length === 0) {
    return {
      admitted: false,
      reason: 'no_region',
      detail: 'the task names no allowed region',
    };
  }

  const regions = await tx
    .select()
    .from(tables.regions)
    .where(
      and(eq(tables.regions.tenantId, input.tenantId), inArray(tables.regions.id, allowedRegions)),
    );

  let chosenRegion: (typeof regions)[number] | undefined;
  for (const region of regions) {
    if (region.actualState !== 'active' && region.actualState !== 'degraded') continue;
    const capacity = await regionCapacity(tx, input.tenantId, region.id);
    const running = await runningTasksInRegion(tx, input.tenantId, region.id);
    if (running < capacity) {
      chosenRegion = region;
      break;
    }
  }
  if (chosenRegion === undefined) {
    return {
      admitted: false,
      reason: 'region_full',
      detail: 'no allowed region has a free worker slot',
    };
  }

  const agents = await tx
    .select({ instance: tables.agentInstances, role: tables.agentDefinitions.role })
    .from(tables.agentInstances)
    .innerJoin(
      tables.agentDefinitions,
      eq(tables.agentInstances.agentDefinitionId, tables.agentDefinitions.id),
    )
    .where(
      and(
        eq(tables.agentInstances.tenantId, input.tenantId),
        inArray(tables.agentInstances.status, ['idle', 'active']),
        sql`${tables.agentInstances.currentTaskId} is null`,
      ),
    )
    .orderBy(asc(tables.agentInstances.createdAt), asc(tables.agentInstances.id))
    .limit(20);
  const chosenAgent = agents.find((candidate) =>
    ['worker', 'region_manager', 'general_manager'].includes(candidate.role),
  );
  if (chosenAgent === undefined) {
    return {
      admitted: false,
      reason: 'no_agent',
      detail: 'no idle worker agent is available',
    };
  }

  const attemptNoRow = await tx
    .select({ max: sql<string>`coalesce(max(${tables.taskAttempts.attemptNo}), 0)` })
    .from(tables.taskAttempts)
    .where(
      and(
        eq(tables.taskAttempts.tenantId, input.tenantId),
        eq(tables.taskAttempts.taskId, input.taskId),
      ),
    );
  const attemptNo = Number(attemptNoRow[0]?.max ?? 0) + 1;
  const attemptId = newId(nowMs);

  await tx.insert(tables.taskAttempts).values({
    id: attemptId,
    tenantId: input.tenantId,
    taskId: input.taskId,
    attemptNo,
    agentInstanceId: chosenAgent.instance.id,
    status: 'running',
    superseded: false,
    startedAt: new Date(nowMs),
  });

  assertTaskTransition(task.status as TaskStatus, 'dispatching');
  await tx
    .update(tables.tasks)
    .set({
      status: 'dispatching',
      currentAttemptId: attemptId,
      queuedAt: task.queuedAt ?? new Date(nowMs),
      updatedAt: new Date(nowMs),
      version: sql`${tables.tasks.version} + 1`,
    })
    .where(eq(tables.tasks.id, task.id));

  await tx
    .update(tables.agentInstances)
    .set({
      status: 'queued',
      currentTaskId: input.taskId,
      currentRegionId: chosenRegion.id,
      updatedAt: new Date(nowMs),
      version: sql`${tables.agentInstances.version} + 1`,
    })
    .where(eq(tables.agentInstances.id, chosenAgent.instance.id));

  await appendTaskEvent(tx, {
    tenantId: input.tenantId,
    taskId: input.taskId,
    eventType: TASK_EVENTS.dispatched,
    data: {
      attempt_id: attemptId,
      attempt_no: attemptNo,
      agent_instance_id: chosenAgent.instance.id,
      region_id: chosenRegion.id,
    },
    nowMs,
    agentInstanceId: chosenAgent.instance.id,
    attemptId,
    regionId: chosenRegion.id,
  });

  return {
    admitted: true,
    reason: 'admitted',
    detail: `dispatched to ${chosenRegion.slug} on agent ${chosenAgent.instance.id}`,
    region_id: chosenRegion.id,
    agent_instance_id: chosenAgent.instance.id,
    attempt_id: attemptId,
  };
}

async function regionCapacity(tx: Tx, tenantId: string, regionId: string): Promise<number> {
  const rows = await tx
    .select({ bundle: tables.regionVersions.bundle })
    .from(tables.regionVersions)
    .where(
      and(
        eq(tables.regionVersions.tenantId, tenantId),
        eq(tables.regionVersions.regionId, regionId),
      ),
    )
    .orderBy(sql`${tables.regionVersions.versionNo} desc`)
    .limit(1);
  const bundle = rows[0]?.bundle as { capacity?: { workers?: number } } | undefined;
  const workers = bundle?.capacity?.workers;
  return typeof workers === 'number' && workers > 0 ? workers : DEFAULT_MAX_WORKERS;
}

async function runningTasksInRegion(tx: Tx, tenantId: string, regionId: string): Promise<number> {
  const rows = await tx
    .select({ count: sql<string>`count(*)` })
    .from(tables.tasks)
    .where(
      and(
        eq(tables.tasks.tenantId, tenantId),
        inArray(tables.tasks.status, [...RUNNING_STATUSES]),
        sql`${tables.tasks.allowedRegions} @> ${JSON.stringify([regionId])}::jsonb`,
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/** Move a dispatched task to running; the executor calls this once it begins work. */
export async function startTask(
  tx: Tx,
  input: { readonly tenantId: string; readonly taskId: string; readonly nowMs?: number },
): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const rows = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');
  const task = rows[0];
  if (task === undefined) throw new ProtocolError('VALIDATION_FAILED', 'task does not exist');
  assertTaskTransition(task.status as TaskStatus, 'running');

  await tx
    .update(tables.tasks)
    .set({
      status: 'running',
      startedAt: task.startedAt ?? new Date(nowMs),
      updatedAt: new Date(nowMs),
      version: sql`${tables.tasks.version} + 1`,
    })
    .where(eq(tables.tasks.id, task.id));

  if (task.currentAttemptId !== null) {
    await tx
      .update(tables.taskAttempts)
      .set({ status: 'running', startedAt: new Date(nowMs), updatedAt: new Date(nowMs) })
      .where(eq(tables.taskAttempts.id, task.currentAttemptId));
  }
  if (task.currentAttemptId !== null) {
    const attempt = await tx
      .select({ agentInstanceId: tables.taskAttempts.agentInstanceId })
      .from(tables.taskAttempts)
      .where(eq(tables.taskAttempts.id, task.currentAttemptId))
      .limit(1);
    const agentId = attempt[0]?.agentInstanceId;
    if (agentId !== null && agentId !== undefined) {
      await tx
        .update(tables.agentInstances)
        .set({
          status: 'executing',
          lastProgressAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
          version: sql`${tables.agentInstances.version} + 1`,
        })
        .where(eq(tables.agentInstances.id, agentId));
    }
  }

  await appendTaskEvent(tx, {
    tenantId: input.tenantId,
    taskId: input.taskId,
    eventType: TASK_EVENTS.started,
    data: { attempt_id: task.currentAttemptId },
    nowMs,
    ...(task.currentAttemptId === null ? {} : { attemptId: task.currentAttemptId }),
  });
}

/** Record progress without changing the task's terminal state. */
export async function recordTaskProgress(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly step: string;
    readonly summary: string;
    readonly nowMs?: number;
  },
): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  if (input.step.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'progress needs a step');
  }
  const rows = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');
  const task = rows[0];
  if (task === undefined) throw new ProtocolError('VALIDATION_FAILED', 'task does not exist');
  if (task.status !== 'running' && task.status !== 'waiting_tool') {
    throw new ProtocolError('VALIDATION_FAILED', `task is ${task.status}, not in progress`);
  }

  await tx
    .update(tables.tasks)
    .set({ updatedAt: new Date(nowMs), version: sql`${tables.tasks.version} + 1` })
    .where(eq(tables.tasks.id, task.id));

  if (task.currentAttemptId !== null) {
    const attempt = await tx
      .select({ agentInstanceId: tables.taskAttempts.agentInstanceId })
      .from(tables.taskAttempts)
      .where(eq(tables.taskAttempts.id, task.currentAttemptId))
      .limit(1);
    const agentId = attempt[0]?.agentInstanceId;
    if (agentId !== null && agentId !== undefined) {
      await tx
        .update(tables.agentInstances)
        .set({
          currentStep: input.step,
          lastProgressAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
          version: sql`${tables.agentInstances.version} + 1`,
        })
        .where(eq(tables.agentInstances.id, agentId));
    }
  }

  await appendTaskEvent(tx, {
    tenantId: input.tenantId,
    taskId: input.taskId,
    eventType: TASK_EVENTS.progress,
    data: { step: input.step, summary: input.summary.slice(0, 500) },
    nowMs,
    ...(task.currentAttemptId === null ? {} : { attemptId: task.currentAttemptId }),
  });
}

export type CompletionStatus = 'succeeded' | 'failed' | 'partially_succeeded' | 'result_unknown';

const COMPLETION_EVENTS: Readonly<Record<CompletionStatus, string>> = {
  succeeded: TASK_EVENTS.completed,
  failed: TASK_EVENTS.failed,
  partially_succeeded: TASK_EVENTS.partiallySucceeded,
  result_unknown: TASK_EVENTS.resultUnknown,
};

/** Complete the current attempt and release the worker agent. */
export async function completeTask(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly status: CompletionStatus;
    readonly result: Record<string, unknown>;
    readonly nowMs?: number;
  },
): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const rows = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');
  const task = rows[0];
  if (task === undefined) throw new ProtocolError('VALIDATION_FAILED', 'task does not exist');
  assertTaskTransition(task.status as TaskStatus, input.status);

  await tx
    .update(tables.tasks)
    .set({
      status: input.status,
      finishedAt: new Date(nowMs),
      updatedAt: new Date(nowMs),
      version: sql`${tables.tasks.version} + 1`,
    })
    .where(eq(tables.tasks.id, task.id));

  let agentId: string | null = null;
  if (task.currentAttemptId !== null) {
    const attempt = await tx
      .select({ agentInstanceId: tables.taskAttempts.agentInstanceId })
      .from(tables.taskAttempts)
      .where(eq(tables.taskAttempts.id, task.currentAttemptId))
      .limit(1);
    agentId = attempt[0]?.agentInstanceId ?? null;
    await tx
      .update(tables.taskAttempts)
      .set({
        status: input.status,
        result: input.result,
        finishedAt: new Date(nowMs),
        updatedAt: new Date(nowMs),
      })
      .where(eq(tables.taskAttempts.id, task.currentAttemptId));
  }

  if (agentId !== null) {
    await tx
      .update(tables.agentInstances)
      .set({
        status: 'idle',
        currentTaskId: null,
        currentStep: null,
        lastProgressAt: new Date(nowMs),
        updatedAt: new Date(nowMs),
        version: sql`${tables.agentInstances.version} + 1`,
      })
      .where(eq(tables.agentInstances.id, agentId));
  }

  await appendTaskEvent(tx, {
    tenantId: input.tenantId,
    taskId: input.taskId,
    eventType: COMPLETION_EVENTS[input.status],
    data: { status: input.status, result: input.result },
    nowMs,
    ...(agentId === null ? {} : { agentInstanceId: agentId }),
    ...(task.currentAttemptId === null ? {} : { attemptId: task.currentAttemptId }),
  });
}

/** Put a retryable task back in the queue; the next admission creates a new attempt. */
export async function scheduleRetry(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly reason: string;
    readonly retryAfterMs?: number;
    readonly nowMs?: number;
  },
): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const rows = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');
  const task = rows[0];
  if (task === undefined) throw new ProtocolError('VALIDATION_FAILED', 'task does not exist');
  assertTaskTransition(task.status as TaskStatus, 'retry_wait');

  await tx
    .update(tables.tasks)
    .set({
      status: 'retry_wait',
      queuedAt: new Date(nowMs + (input.retryAfterMs ?? 0)),
      updatedAt: new Date(nowMs),
      version: sql`${tables.tasks.version} + 1`,
    })
    .where(eq(tables.tasks.id, task.id));

  await appendTaskEvent(tx, {
    tenantId: input.tenantId,
    taskId: input.taskId,
    eventType: TASK_EVENTS.retryScheduled,
    data: {
      reason: input.reason,
      retry_after_ms: input.retryAfterMs ?? 0,
      attempt_id: task.currentAttemptId,
    },
    nowMs,
    ...(task.currentAttemptId === null ? {} : { attemptId: task.currentAttemptId }),
  });
}
