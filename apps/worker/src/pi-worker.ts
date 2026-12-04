/**
 * Bounded worker for code.task.execute.v1 (WH-SPEC-001 §35.7, §48.8).
 *
 * It accepts only tasks whose data_scope explicitly declares code_task; ordinary tasks are never
 * executed by Pi. Operation start/recovery is handled by PiCodeProvider and its durable store, while
 * this adapter keeps task_attempts and task state authoritative in the centre.
 */

import { and, eq, inArray } from 'drizzle-orm';

import { ProtocolError } from '@world-harness/protocol';
import { tables, type Db } from '@world-harness/events';
import { acknowledgeCancel, completeTask, startTask } from '@world-harness/tasks';
import {
  type CodeTaskProvider,
  type CodeTaskRequest,
  type CodeTaskState,
} from '@world-harness/region-coding';

interface ActiveOperation {
  readonly operationId: string;
  readonly taskId: string;
}

export interface PiTaskWorkerOptions {
  readonly db: Db;
  readonly tenantId: string;
  readonly provider: CodeTaskProvider;
  readonly allowedRoot: string;
  readonly now?: () => number;
}

export interface PiTaskWorkerReport {
  considered: number;
  started: number;
  completed: number;
  cancelled: number;
  failed: number;
  unknown: number;
}

const EMPTY: PiTaskWorkerReport = {
  considered: 0,
  started: 0,
  completed: 0,
  cancelled: 0,
  failed: 0,
  unknown: 0,
};

export class PiTaskWorker {
  private readonly active = new Map<string, ActiveOperation>();
  private readonly db: Db;
  private readonly tenantId: string;
  private readonly provider: CodeTaskProvider;
  private readonly allowedRoot: string;
  private readonly now: () => number;

  constructor(options: PiTaskWorkerOptions) {
    this.db = options.db;
    this.tenantId = options.tenantId;
    this.provider = options.provider;
    this.allowedRoot = options.allowedRoot;
    this.now = options.now ?? Date.now;
  }

  async tick(): Promise<PiTaskWorkerReport> {
    const report = { ...EMPTY };
    for (const operation of [...this.active.values()]) await this.advance(operation, report);
    const rows = await this.db
      .select({ task: tables.tasks, attemptId: tables.taskAttempts.id })
      .from(tables.taskAttempts)
      .innerJoin(
        tables.tasks,
        and(
          eq(tables.taskAttempts.taskId, tables.tasks.id),
          eq(tables.tasks.currentAttemptId, tables.taskAttempts.id),
        ),
      )
      .where(
        and(
          eq(tables.taskAttempts.tenantId, this.tenantId),
          eq(tables.taskAttempts.status, 'running'),
          inArray(tables.tasks.status, ['dispatching', 'running', 'cancel_requested']),
        ),
      );
    return this.processRows(rows, report);
  }

  private async processRows(
    rows: readonly { task: typeof tables.tasks.$inferSelect; attemptId: string }[],
    report: PiTaskWorkerReport,
  ): Promise<PiTaskWorkerReport> {
    for (const { task, attemptId } of rows) {
      if (task.currentAttemptId !== attemptId) continue;
      const scope = task.spec as { data_scope?: { code_task?: unknown } } | null;
      if (scope?.data_scope?.code_task === undefined) continue;
      report.considered += 1;
      if (this.active.has(task.id)) continue;
      if (task.status === 'cancel_requested') continue;
      try {
        const request = codeTaskRequest(task, this.allowedRoot);
        if (task.status === 'dispatching') {
          await this.db.transaction(async (tx) =>
            startTask(tx, {
              tenantId: this.tenantId,
              taskId: task.id,
              nowMs: this.now(),
            }),
          );
        }
        const { operationId } = await this.provider.start(request);
        this.active.set(task.id, { operationId, taskId: task.id });
        report.started += 1;
      } catch (error) {
        if (error instanceof ProtocolError && error.code === 'IDEMPOTENCY_CONFLICT') throw error;
        await this.completeFailure(task, error);
        report.failed += 1;
      }
    }
    return report;
  }

  private async advance(active: ActiveOperation, report: PiTaskWorkerReport): Promise<void> {
    const state = await this.provider.status(active.operationId);
    if (state.finishedAt === null) {
      const [task] = await this.db
        .select({ status: tables.tasks.status })
        .from(tables.tasks)
        .where(and(eq(tables.tasks.tenantId, this.tenantId), eq(tables.tasks.id, active.taskId)));
      if (task?.status === 'cancel_requested') await this.provider.cancel(active.operationId);
      return;
    }
    if (state.status === 'cancelled') {
      await this.db.transaction(async (tx) =>
        acknowledgeCancel(tx, {
          tenantId: this.tenantId,
          taskId: active.taskId,
          acknowledgedBy: 'worker:pi',
          outcome: { status: 'cancelled' },
          nowMs: this.now(),
          ...(state.detail === undefined ? {} : { detail: state.detail }),
        }),
      );
      this.active.delete(active.taskId);
      report.cancelled += 1;
    } else if (state.status === 'unknown') {
      const [task] = await this.db
        .select({ status: tables.tasks.status })
        .from(tables.tasks)
        .where(and(eq(tables.tasks.tenantId, this.tenantId), eq(tables.tasks.id, active.taskId)));
      if (task?.status === 'cancel_requested') {
        await this.db.transaction(async (tx) =>
          acknowledgeCancel(tx, {
            tenantId: this.tenantId,
            taskId: active.taskId,
            acknowledgedBy: 'worker:pi',
            outcome: { status: 'result_unknown', externalOperationId: active.operationId },
            nowMs: this.now(),
            detail: state.detail ?? 'Pi operation outcome is unknown',
          }),
        );
      } else {
        await this.db.transaction(async (tx) =>
          completeTask(tx, {
            tenantId: this.tenantId,
            taskId: active.taskId,
            status: 'result_unknown',
            result: { operation_id: active.operationId, detail: state.detail },
            nowMs: this.now(),
          }),
        );
      }
      this.active.delete(active.taskId);
      report.unknown += 1;
    } else if (state.status === 'succeeded' || state.status === 'failed') {
      await this.db.transaction(async (tx) =>
        completeTask(tx, {
          tenantId: this.tenantId,
          taskId: active.taskId,
          status: state.status === 'succeeded' ? 'succeeded' : 'failed',
          result: resultPackage(state),
          nowMs: this.now(),
        }),
      );
      this.active.delete(active.taskId);
      if (state.status === 'succeeded') report.completed += 1;
      else report.failed += 1;
    }
  }

  private async completeFailure(
    task: typeof tables.tasks.$inferSelect,
    error: unknown,
  ): Promise<void> {
    await this.db.transaction(async (tx) =>
      completeTask(tx, {
        tenantId: this.tenantId,
        taskId: task.id,
        status: 'failed',
        result: {
          failure: 'pi_worker_rejected',
          code: error instanceof ProtocolError ? error.code : 'INTERNAL',
        },
        nowMs: this.now(),
      }),
    );
  }
}

function codeTaskRequest(
  task: typeof tables.tasks.$inferSelect,
  allowedRoot: string,
): CodeTaskRequest {
  const scope = task.spec as { data_scope?: { code_task?: Record<string, unknown> } };
  const code = scope.data_scope?.code_task;
  if (code === undefined)
    throw new ProtocolError('VALIDATION_FAILED', 'task has no code_task declaration');
  const workspaceName = code['workspace_name'];
  if (
    typeof workspaceName !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(workspaceName)
  ) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'code_task.workspace_name must be a bounded directory name',
    );
  }
  const repository = code['repository'] ?? 'synthetic/local';
  const branch = code['branch'] ?? 'main';
  const testCommand = code['test_command'];
  if (typeof repository !== 'string' || typeof branch !== 'string') {
    throw new ProtocolError('VALIDATION_FAILED', 'code_task repository and branch must be strings');
  }
  return {
    taskId: task.id,
    goal: task.goal,
    repository,
    branch,
    workspacePath: `${allowedRoot}/${workspaceName}`,
    ...(typeof testCommand === 'string' ? { testCommand } : {}),
  };
}

function resultPackage(state: CodeTaskState): Record<string, unknown> {
  return {
    operation_id: state.operationId,
    changes: state.changes,
    command_output: state.commandOutput ?? [],
    cost_minor: state.costMinor,
    ...(state.detail === undefined ? {} : { detail: state.detail }),
  };
}
