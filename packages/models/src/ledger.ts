/**
 * Model request accounting and the usage ledger (WH-SPEC-001 §9.6).
 *
 * The ledger is the answer to "what did this cost and why", so it obeys three rules:
 *
 *  1. **Append-only.** A usage row is a fact: it records tokens the provider actually
 *     billed. Nothing rewrites it — corrections are new rows, matching the event-store
 *     philosophy (§15.1: 原始档案原则上追加且不可修改).
 *  2. **Actual, not estimated.** `model_requests.estimated_cost_minor` exists for the
 *     pre-flight budget check; the ledger records what the provider reported. When the
 *     provider gives no price, `cost_minor` stays 0 and the row is flagged by
 *     `currency = 'unknown'` rather than inventing a number.
 *  3. **Bounded before it starts.** `assertBudget` refuses a request whose estimate would
 *     exceed the remaining task budget, so a runaway loop stops at the boundary instead of
 *     after the money is spent (§9.6 "任务达到预算后停止发起新模型请求").
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import { newId, MODEL_EVENTS, ProtocolError, type Sensitivity } from '@world-harness/protocol';
import { EventStore, type Db, type Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

export interface RecordUsageInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly model: string;
  readonly agentInstanceId: string | null;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly contextRef: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Actual cost in minor units, or null when the provider does not report pricing. */
  readonly costMinor: number | null;
  readonly sensitivity: Sensitivity;
  readonly traceId: string | null;
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  readonly errorCode?: string | null;
}

/**
 * Write the request row and its ledger entry together.
 *
 * Both go in one transaction because a request row without its cost is worse than useless
 * for budgeting: the next pre-flight check would under-count and let the task overspend.
 */
export async function recordUsage(tx: Tx, input: RecordUsageInput): Promise<{ requestId: string }> {
  const requestId = newId();
  const now = new Date();

  await tx.insert(tables.modelRequests).values({
    id: requestId,
    tenantId: input.tenantId,
    providerId: input.providerId,
    model: input.model,
    agentInstanceId: input.agentInstanceId,
    taskId: input.taskId,
    attemptId: input.attemptId,
    contextRef: input.contextRef,
    status: input.status,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    estimatedCostMinor: input.costMinor,
    actualCostMinor: input.costMinor,
    errorCode: input.errorCode ?? null,
    startedAt: now,
    finishedAt: now,
    traceId: input.traceId,
    createdAt: now,
  });

  await tx.insert(tables.usageLedger).values({
    id: newId(),
    tenantId: input.tenantId,
    modelRequestId: requestId,
    providerId: input.providerId,
    agentInstanceId: input.agentInstanceId,
    taskId: input.taskId,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    costMinor: input.costMinor ?? 0,
    // `unknown` marks "the provider does not report price" instead of pretending it was free.
    currency: input.costMinor === null ? 'unknown' : 'USD',
    occurredAt: now,
    createdAt: now,
  });

  // Keep the task's spent counter authoritative for the next pre-flight check.
  if (input.taskId !== null && input.costMinor !== null && input.costMinor > 0) {
    await tx
      .update(tables.tasks)
      .set({ spentModelMinor: sql`${tables.tasks.spentModelMinor} + ${input.costMinor}` })
      .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)));
  }

  const lifecycleEvent =
    input.status === 'succeeded'
      ? MODEL_EVENTS.streamFinished
      : input.status === 'cancelled'
        ? MODEL_EVENTS.requestCancelled
        : MODEL_EVENTS.requestFailed;

  const store = new EventStore(tx);
  for (const eventType of [lifecycleEvent, MODEL_EVENTS.usageRecorded]) {
    await store.append(
      {
        tenant_id: input.tenantId,
        occurred_at: now.toISOString(),
        received_at: new Date().toISOString(),
        source: { kind: 'system', id: 'model-gateway' },
        subject: { kind: 'model_request', id: requestId },
        ...(input.agentInstanceId === null ? {} : { agent_instance_id: input.agentInstanceId }),
        ...(input.taskId === null ? {} : { task_id: input.taskId }),
        ...(input.attemptId === null ? {} : { attempt_id: input.attemptId }),
        ...(input.traceId === null ? {} : { trace_id: input.traceId }),
        sensitivity: 'internal',
        event_type: eventType,
        data: {
          request_id: requestId,
          provider_id: input.providerId,
          model: input.model,
          status: input.status,
          input_tokens: input.inputTokens,
          output_tokens: input.outputTokens,
          cost_minor: input.costMinor,
          currency: input.costMinor === null ? 'unknown' : 'USD',
          ...(input.errorCode === undefined || input.errorCode === null
            ? {}
            : { error_code: input.errorCode }),
        },
      },
      newId(),
    );
  }

  return { requestId };
}

export interface BudgetVerdict {
  readonly remainingMinor: number | null;
  readonly spentMinor: number;
  readonly budgetMinor: number | null;
}

/**
 * Read a task's budget position from the persisted counters.
 *
 * Reading the task row (not an in-memory accumulator) is the point: a worker restart must
 * not reset the budget, and two workers serving the same task must see the same number
 * (§9.3 "不能仅依赖进程内计数").
 */
export async function readBudget(
  db: Db | Tx,
  tenantId: string,
  taskId: string,
): Promise<BudgetVerdict> {
  const rows = await db
    .select({
      spent: tables.tasks.spentModelMinor,
      budget: tables.tasks.budget,
    })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.id, taskId)))
    .limit(1);

  const row = rows[0];
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `task ${taskId} does not exist`, {
      details: { task_id: taskId },
    });
  }

  const budget = row.budget as { max_model_cost?: number } | null;
  const limit = typeof budget?.max_model_cost === 'number' ? budget.max_model_cost : null;
  const spent = Number(row.spent ?? 0);

  return {
    spentMinor: spent,
    budgetMinor: limit,
    remainingMinor: limit === null ? null : Math.max(0, limit - spent),
  };
}

/** Refuse to start a request that would exceed the task's remaining budget. */
export function assertBudget(verdict: BudgetVerdict, estimatedMinor: number | null): void {
  if (estimatedMinor === null || verdict.remainingMinor === null) return;
  if (estimatedMinor > verdict.remainingMinor) {
    throw new ProtocolError('BUDGET_EXCEEDED', 'the task budget does not cover this request', {
      details: {
        estimated_minor: estimatedMinor,
        remaining_minor: verdict.remainingMinor,
        budget_minor: verdict.budgetMinor,
        spent_minor: verdict.spentMinor,
      },
    });
  }
}

/** Spend summary for one task — powers the agent panel and the budget display. */
export interface SpendSummary {
  readonly modelRequests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMinor: number;
  readonly unknownPricedRequests: number;
}

export async function summarizeSpend(
  db: Db | Tx,
  tenantId: string,
  taskId: string,
): Promise<SpendSummary> {
  const rows = await db
    .select({
      requests: sql<string>`count(*)`,
      inputTokens: sql<string>`coalesce(sum(${tables.usageLedger.inputTokens}), 0)`,
      outputTokens: sql<string>`coalesce(sum(${tables.usageLedger.outputTokens}), 0)`,
      costMinor: sql<string>`coalesce(sum(${tables.usageLedger.costMinor}), 0)`,
      unknown: sql<string>`count(*) filter (where ${tables.usageLedger.currency} = 'unknown')`,
    })
    .from(tables.usageLedger)
    .where(and(eq(tables.usageLedger.tenantId, tenantId), eq(tables.usageLedger.taskId, taskId)));

  const row = rows[0];
  return {
    modelRequests: Number(row?.requests ?? 0),
    inputTokens: Number(row?.inputTokens ?? 0),
    outputTokens: Number(row?.outputTokens ?? 0),
    costMinor: Number(row?.costMinor ?? 0),
    unknownPricedRequests: Number(row?.unknown ?? 0),
  };
}

/** Tenant-wide spend, for the model panel and the daily check (§47.1). */
export async function summarizeTenantSpend(db: Db | Tx, tenantId: string): Promise<SpendSummary> {
  const rows = await db
    .select({
      requests: sql<string>`count(*)`,
      inputTokens: sql<string>`coalesce(sum(${tables.usageLedger.inputTokens}), 0)`,
      outputTokens: sql<string>`coalesce(sum(${tables.usageLedger.outputTokens}), 0)`,
      costMinor: sql<string>`coalesce(sum(${tables.usageLedger.costMinor}), 0)`,
      unknown: sql<string>`count(*) filter (where ${tables.usageLedger.currency} = 'unknown')`,
    })
    .from(tables.usageLedger)
    .where(eq(tables.usageLedger.tenantId, tenantId));

  const row = rows[0];
  return {
    modelRequests: Number(row?.requests ?? 0),
    inputTokens: Number(row?.inputTokens ?? 0),
    outputTokens: Number(row?.outputTokens ?? 0),
    costMinor: Number(row?.costMinor ?? 0),
    unknownPricedRequests: Number(row?.unknown ?? 0),
  };
}

export interface ModelRequestView {
  readonly request_id: string;
  readonly provider_id: string;
  readonly model: string;
  readonly status: string;
  readonly task_id: string | null;
  readonly agent_instance_id: string | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cost_minor: number | null;
  readonly error_code: string | null;
  readonly created_at: string;
}

/** Recent model requests, newest first. Metadata only — never the prompt or completion. */
export async function listModelRequests(
  db: Db,
  tenantId: string,
  limit = 50,
): Promise<readonly ModelRequestView[]> {
  const rows = await db
    .select()
    .from(tables.modelRequests)
    .where(eq(tables.modelRequests.tenantId, tenantId))
    .orderBy(desc(tables.modelRequests.createdAt))
    .limit(Math.min(limit, 200));

  return rows.map((row) => ({
    request_id: row.id,
    provider_id: row.providerId,
    model: row.model,
    status: row.status,
    task_id: row.taskId,
    agent_instance_id: row.agentInstanceId,
    input_tokens: row.inputTokens,
    output_tokens: row.outputTokens,
    cost_minor: row.actualCostMinor ?? row.estimatedCostMinor,
    error_code: row.errorCode,
    created_at: row.createdAt.toISOString(),
  }));
}
