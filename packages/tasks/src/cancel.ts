/**
 * Task cancellation (WH-SPEC-001 §30.4, §47.10; acceptance TK-03/TK-04).
 *
 * Two shapes, because a task has two kinds of "stopped":
 *
 *  - **Queued work is cancelled outright.** Nothing has run, so there is no external effect to
 *    reconcile; the row moves straight to `cancelled` and the scheduler's gate refuses it.
 *  - **Running work is asked to stop.** The task moves to `cancel_requested`, its presence sessions
 *    are suspended so no *new* tool call can start, and the executor decides how to stop safely.
 *    When it reports back, `acknowledgeCancel` records `cancelled` — or `result_unknown` when the
 *    in-flight call may have had an effect. That is the honest outcome; calling it "cancelled"
 *    would hide an unreconciled side effect.
 *
 * The reason is written into the event payload, so "why did this stop?" is answerable from the
 * timeline rather than from whoever pressed the button.
 */

import { and, eq, inArray } from 'drizzle-orm';

import { ProtocolError, REGION_EVENTS, TASK_EVENTS, newId } from '@world-harness/protocol';
import { EventStore, tables, type Tx } from '@world-harness/events';

import { assertTaskTransition, TERMINAL_TASK_STATUSES, type TaskStatus } from './task.js';

/**
 * Statuses where nothing external is in flight: cancellation is immediate and final.
 *
 * `waiting_input` and `blocked` belong here too — the task is parked, not executing, so there is
 * no side effect that could have landed between the request and the decision.
 */
const IMMEDIATE: readonly TaskStatus[] = [
  'draft',
  'proposed',
  'awaiting_approval',
  'queued',
  'retry_wait',
  'waiting_input',
  'blocked',
];

/** Statuses where work may be in flight: cancellation is a request the executor acknowledges. */
const REQUESTABLE: readonly TaskStatus[] = [
  'dispatching',
  'running',
  'waiting_tool',
  'verifying',
  'cancel_requested',
];

export interface CancelDeps {
  /**
   * Suspend every active presence session for the task. Wired by the caller so this package does
   * not depend on the regions package; the default does nothing, which is only acceptable in tests.
   */
  readonly suspendSessions?: (taskId: string) => Promise<number>;
}

export type CancelOutcome =
  | { readonly status: 'cancelled'; readonly immediate: true }
  | { readonly status: 'cancel_requested'; readonly already_requested: boolean }
  | { readonly status: 'refused'; readonly reason: 'not_found' | 'terminal' | 'not_cancellable' };

export interface RequestCancelInput {
  readonly tenantId: string;
  readonly taskId: string;
  readonly requestedBy: string;
  readonly reason: string;
  readonly nowMs: number;
}

export async function requestCancel(
  tx: Tx,
  deps: CancelDeps,
  input: RequestCancelInput,
): Promise<CancelOutcome> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a cancellation must record a reason');
  }

  const [task] = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');

  if (task === undefined) return { status: 'refused', reason: 'not_found' };

  const status = task.status as TaskStatus;
  if (TERMINAL_TASK_STATUSES.includes(status)) {
    return { status: 'refused', reason: 'terminal' };
  }
  if (status === 'cancel_requested') {
    // Idempotent: pressing cancel twice is one request, and the audit trail says so once.
    return { status: 'cancel_requested', already_requested: true };
  }

  const store = new EventStore(tx);
  const base = {
    tenant_id: input.tenantId,
    occurred_at: new Date(input.nowMs).toISOString(),
    received_at: new Date(input.nowMs).toISOString(),
    source: { kind: 'user', id: input.requestedBy },
    subject: { kind: 'task', id: input.taskId },
    task_id: input.taskId,
    sensitivity: 'internal' as const,
  };

  if (IMMEDIATE.includes(status)) {
    assertTaskTransition(status, 'cancelled');
    await tx
      .update(tables.tasks)
      .set({
        status: 'cancelled',
        finishedAt: new Date(input.nowMs),
        updatedAt: new Date(input.nowMs),
      })
      .where(eq(tables.tasks.id, input.taskId));

    await store.append(
      {
        ...base,
        event_type: TASK_EVENTS.cancelled,
        data: { from: status, reason: input.reason, requested_by: input.requestedBy },
      },
      newId(),
    );

    return { status: 'cancelled', immediate: true };
  }

  if (!REQUESTABLE.includes(status)) {
    return { status: 'refused', reason: 'not_cancellable' };
  }

  assertTaskTransition(status, 'cancel_requested');
  await tx
    .update(tables.tasks)
    .set({ status: 'cancel_requested', updatedAt: new Date(input.nowMs) })
    .where(eq(tables.tasks.id, input.taskId));

  await store.append(
    {
      ...base,
      event_type: TASK_EVENTS.cancelRequested,
      data: { from: status, reason: input.reason, requested_by: input.requestedBy },
    },
    newId(),
  );

  // No new tool call may start from here on. The in-flight one finishes or is stopped by the
  // executor; either way its result has to be acknowledged.
  if (deps.suspendSessions !== undefined) {
    const suspended = await deps.suspendSessions(input.taskId);
    if (suspended > 0) {
      await store.append(
        {
          ...base,
          event_type: REGION_EVENTS.sessionSuspended,
          data: { sessions: suspended, reason: 'task cancel requested' },
        },
        newId(),
      );
    }
  }

  return { status: 'cancel_requested', already_requested: false };
}

export type CancelAck =
  | { readonly status: 'cancelled' }
  | { readonly status: 'result_unknown'; readonly externalOperationId?: string };

/**
 * Record how a running task actually stopped.
 *
 * `cancelled` means the executor confirmed nothing was left in flight. `result_unknown` means a
 * call may have had an external effect — the task must be reconciled, not silently buried.
 */
export async function acknowledgeCancel(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly acknowledgedBy: string;
    readonly outcome: CancelAck;
    readonly nowMs: number;
    readonly detail?: string;
  },
): Promise<{ readonly status: 'cancelled' | 'result_unknown' }> {
  const [task] = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .for('update');

  if (task === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such task');
  if (task.status !== 'cancel_requested') {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'only a task with a pending cancel request can be acknowledged',
      { details: { status: task.status } },
    );
  }
  if (input.outcome.status === 'result_unknown' && (input.detail ?? '').trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an unknown outcome needs a reason');
  }

  const target = input.outcome.status === 'cancelled' ? 'cancelled' : 'result_unknown';
  assertTaskTransition('cancel_requested', target);

  await tx
    .update(tables.tasks)
    .set({ status: target, finishedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(eq(tables.tasks.id, input.taskId));

  if (task.currentAttemptId !== null) {
    await tx
      .update(tables.taskAttempts)
      .set({
        status: target,
        result: {
          status: target,
          detail: input.detail ?? null,
          external_operation_id:
            input.outcome.status === 'result_unknown'
              ? (input.outcome.externalOperationId ?? null)
              : null,
        },
        finishedAt: new Date(input.nowMs),
        updatedAt: new Date(input.nowMs),
      })
      .where(
        and(
          eq(tables.taskAttempts.id, task.currentAttemptId),
          eq(tables.taskAttempts.tenantId, input.tenantId),
        ),
      );
    const [attempt] = await tx
      .select({ agentInstanceId: tables.taskAttempts.agentInstanceId })
      .from(tables.taskAttempts)
      .where(eq(tables.taskAttempts.id, task.currentAttemptId))
      .limit(1);
    if (attempt?.agentInstanceId !== null && attempt?.agentInstanceId !== undefined) {
      await tx
        .update(tables.agentInstances)
        .set({
          status: 'idle',
          currentTaskId: null,
          currentStep: null,
          lastProgressAt: new Date(input.nowMs),
          updatedAt: new Date(input.nowMs),
        })
        .where(eq(tables.agentInstances.id, attempt.agentInstanceId));
    }
  }

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: input.acknowledgedBy },
      subject: { kind: 'task', id: input.taskId },
      task_id: input.taskId,
      sensitivity: 'internal',
      event_type:
        input.outcome.status === 'cancelled' ? TASK_EVENTS.cancelled : TASK_EVENTS.resultUnknown,
      data: {
        from: 'cancel_requested',
        detail: input.detail ?? null,
        ...(input.outcome.status === 'result_unknown' &&
        input.outcome.externalOperationId !== undefined
          ? { external_operation_id: input.outcome.externalOperationId }
          : {}),
      },
    },
    newId(),
  );

  return { status: target };
}

/**
 * The scheduler's gate before dispatching.
 *
 * A task cancelled while it sat in the queue must not run because a worker picked it up a moment
 * later. The check reads the row, not a cached queue entry.
 */
export async function assertDispatchable(tx: Tx, tenantId: string, taskId: string): Promise<void> {
  const [row] = await tx
    .select({ status: tables.tasks.status })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.id, taskId)));

  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'no such task');
  }
  if (row.status === 'cancelled' || row.status === 'cancel_requested') {
    throw new ProtocolError('VALIDATION_FAILED', 'the task was cancelled before dispatch', {
      details: { status: row.status },
    });
  }
  if (TERMINAL_TASK_STATUSES.includes(row.status as TaskStatus)) {
    throw new ProtocolError('VALIDATION_FAILED', 'the task already finished', {
      details: { status: row.status },
    });
  }
}

/** Tasks currently waiting for their executor to acknowledge a cancel request. */
export async function pendingCancellations(
  tx: Tx,
  tenantId: string,
): Promise<readonly { taskId: string; updatedAt: string }[]> {
  const rows = await tx
    .select({ taskId: tables.tasks.id, updatedAt: tables.tasks.updatedAt })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.status, 'cancel_requested')));
  return rows.map((row) => ({ taskId: row.taskId, updatedAt: row.updatedAt.toISOString() }));
}

/** Bulk cancellation for a region drain: everything not yet terminal. */
export async function cancelTasksInStatuses(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskIds: readonly string[];
    readonly requestedBy: string;
    readonly reason: string;
    readonly nowMs: number;
  },
  deps: CancelDeps = {},
): Promise<{ readonly cancelled: number; readonly requested: number; readonly refused: number }> {
  let cancelled = 0;
  let requested = 0;
  let refused = 0;
  for (const taskId of input.taskIds) {
    const outcome = await requestCancel(tx, deps, {
      tenantId: input.tenantId,
      taskId,
      requestedBy: input.requestedBy,
      reason: input.reason,
      nowMs: input.nowMs,
    });
    if (outcome.status === 'cancelled') cancelled += 1;
    else if (outcome.status === 'cancel_requested') requested += 1;
    else refused += 1;
  }
  return { cancelled, requested, refused };
}

/** Exists so callers do not re-implement the "which statuses are terminal" list. */
export async function loadTaskStatuses(
  tx: Tx,
  tenantId: string,
  taskIds: readonly string[],
): Promise<readonly { taskId: string; status: string }[]> {
  if (taskIds.length === 0) return [];
  const rows = await tx
    .select({ taskId: tables.tasks.id, status: tables.tasks.status })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), inArray(tables.tasks.id, [...taskIds])));
  return rows;
}
