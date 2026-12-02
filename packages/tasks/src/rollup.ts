/**
 * Subtask roll-up (WH-SPEC-001 §12.2; acceptance TK-07).
 *
 * A parent task with children does not decide its own fate on its children's behalf — it reports
 * exactly what happened to them. The rules:
 *
 *  - **Nothing while a child is still running.** The parent waits; guessing early is how a
 *    "successful" parent ends up with a child that later failed.
 *  - **`partially_succeeded` enumerates.** The event lists succeeded / failed / cancelled /
 *    partially-succeeded child ids, and the latest attempt's error code for each failure. A bare
 *    "partial" would hide which deliverable is missing.
 *  - **`result_unknown` is contagious.** If any child may have had an external effect, the parent
 *    is `result_unknown` even when every other child succeeded. Calling that "partially
 *    succeeded" would invite the caller to retry work that must be reconciled first (§6.5).
 *  - **Nothing achieved is `failed`, not `partially_succeeded`.** Empty success sets are not a
 *    partial success.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import { ProtocolError, TASK_EVENTS, newId } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

import { TERMINAL_TASK_STATUSES, assertTaskTransition, type TaskStatus } from './task.js';

export interface ChildOutcome {
  readonly taskId: string;
  readonly status: TaskStatus;
  readonly errorCode?: string;
}

export type SubtaskRollup =
  | { readonly status: 'waiting'; readonly pending: readonly string[] }
  | {
      readonly status: 'succeeded' | 'failed' | 'partially_succeeded' | 'result_unknown';
      readonly succeeded: readonly string[];
      readonly failed: readonly ChildOutcome[];
      readonly cancelled: readonly string[];
      /** Children that were themselves `partially_succeeded`. */
      readonly partial: readonly string[];
      readonly unknown: readonly string[];
    };

/** Pure aggregation, so the rules are testable without a database. */
export function computeSubtaskRollup(children: readonly ChildOutcome[]): SubtaskRollup {
  if (children.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a parent task with no children has nothing to roll up',
    );
  }

  const pending = children
    .filter((child) => !TERMINAL_TASK_STATUSES.includes(child.status))
    .map((child) => child.taskId);
  if (pending.length > 0) {
    return { status: 'waiting', pending };
  }

  const succeeded = children.filter((child) => child.status === 'succeeded').map((c) => c.taskId);
  const failed = children.filter((child) => child.status === 'failed');
  const cancelled = children.filter((child) => child.status === 'cancelled').map((c) => c.taskId);
  const partial = children
    .filter((child) => child.status === 'partially_succeeded')
    .map((c) => c.taskId);
  const unknown = children
    .filter((child) => child.status === 'result_unknown')
    .map((c) => c.taskId);

  const base = { succeeded, failed, cancelled, partial, unknown };

  // An unresolved external effect outranks every other outcome.
  if (unknown.length > 0) return { status: 'result_unknown', ...base };

  if (succeeded.length === children.length) return { status: 'succeeded', ...base };

  if (succeeded.length === 0 && partial.length === 0) return { status: 'failed', ...base };

  return { status: 'partially_succeeded', ...base };
}

export interface RollupInput {
  readonly tenantId: string;
  readonly parentTaskId: string;
  readonly nowMs: number;
  readonly summary?: string;
}

export interface RollupResult {
  readonly rollup: SubtaskRollup;
  /** False when a child is still running: the parent is unchanged. */
  readonly applied: boolean;
  readonly parentStatus: string;
}

/** Latest attempt error code per failed child, so the rollup says *why* a subtask failed. */
async function failureCodes(
  db: Db | Tx,
  tenantId: string,
  taskIds: readonly string[],
): Promise<Map<string, string>> {
  if (taskIds.length === 0) return new Map();

  const rows = await db
    .select({
      taskId: tables.taskAttempts.taskId,
      errorCode: tables.taskAttempts.errorCode,
      attemptNo: tables.taskAttempts.attemptNo,
    })
    .from(tables.taskAttempts)
    .where(
      and(
        eq(tables.taskAttempts.tenantId, tenantId),
        inArray(tables.taskAttempts.taskId, [...taskIds]),
        sql`${tables.taskAttempts.errorCode} is not null`,
      ),
    )
    .orderBy(desc(tables.taskAttempts.attemptNo));

  const map = new Map<string, string>();
  for (const row of rows) {
    if (!map.has(row.taskId) && row.errorCode !== null) map.set(row.taskId, row.errorCode);
  }
  return map;
}

/**
 * Aggregate a parent's children and, when they are all terminal, move the parent.
 *
 * The parent row is locked first: two schedulers finishing the same last child must not both
 * write a terminal parent state and produce two different events.
 */
export async function rollUpSubtasks(tx: Tx, input: RollupInput): Promise<RollupResult> {
  const [parent] = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.parentTaskId)))
    .for('update');

  if (parent === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `task ${input.parentTaskId} does not exist`);
  }
  if (TERMINAL_TASK_STATUSES.includes(parent.status as TaskStatus)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'the parent task already reached a terminal state',
      {
        details: { status: parent.status },
      },
    );
  }

  const childRows = await tx
    .select({ id: tables.tasks.id, status: tables.tasks.status })
    .from(tables.tasks)
    .where(
      and(
        eq(tables.tasks.tenantId, input.tenantId),
        eq(tables.tasks.parentTaskId, input.parentTaskId),
      ),
    );

  const failedIds = childRows.filter((row) => row.status === 'failed').map((row) => row.id);
  const codes = await failureCodes(tx, input.tenantId, failedIds);

  const children: ChildOutcome[] = childRows.map((row) => ({
    taskId: row.id,
    status: row.status as TaskStatus,
    ...(codes.has(row.id) ? { errorCode: codes.get(row.id)! } : {}),
  }));

  const rollup = computeSubtaskRollup(children);
  if (rollup.status === 'waiting') {
    return { rollup, applied: false, parentStatus: parent.status };
  }

  const from = parent.status as TaskStatus;
  assertTaskTransition(from, rollup.status as TaskStatus);

  await tx
    .update(tables.tasks)
    .set({
      status: rollup.status,
      finishedAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.tasks.id, input.parentTaskId));

  const eventType =
    rollup.status === 'succeeded'
      ? TASK_EVENTS.completed
      : rollup.status === 'failed'
        ? TASK_EVENTS.failed
        : rollup.status === 'result_unknown'
          ? TASK_EVENTS.resultUnknown
          : TASK_EVENTS.partiallySucceeded;

  await new EventStore(tx).append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'task-rollup' },
      subject: { kind: 'task', id: input.parentTaskId },
      task_id: input.parentTaskId,
      sensitivity: 'internal',
      event_type: eventType,
      data: {
        from_status: from,
        child_count: children.length,
        succeeded_ids: rollup.succeeded,
        failed: rollup.failed.map((child) => ({
          task_id: child.taskId,
          error_code: child.errorCode ?? null,
        })),
        cancelled_ids: rollup.cancelled,
        partial_ids: rollup.partial,
        unknown_ids: rollup.unknown,
        ...(input.summary === undefined ? {} : { summary: input.summary }),
      },
    },
    newId(),
  );

  return { rollup, applied: true, parentStatus: rollup.status };
}
