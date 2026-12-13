/**
 * Proactive inspection: a warning becomes work without anyone asking (WH-SPEC-001 §47.1, §12.7).
 *
 * The daily check already finds things that are wrong, and the worker already turns each one into
 * an alert. Neither of those makes anything happen: an alert is a row for a human to read. That is
 * the gap this module closes — a persistent warning becomes a real task in the review region, so
 * the world investigates on its own.
 *
 * The three rules that keep it from becoming noise or a money leak:
 *
 *  - **Only `warning` and `critical` alerts, never `info`.** An informational condition is
 *    something to see, not something to spend a model call on.
 *  - **One open task per alert.** A task is created only when the alert has no unfinished
 *    inspector task, so a condition that persists for a week produces one investigation, not one
 *    per tick. The alert is what dedupes; the task inherits that.
 *  - **Every task carries a budget.** An autonomous loop with no ceiling is exactly what §9.6
 *    exists to prevent, and the whole point here is that nobody is watching.
 *
 * The task it creates is an ordinary task: queued, dispatched by the deterministic scheduler, run
 * by an agent through the gateway. Nothing here bypasses the pipeline, and nothing here pokes an
 * idle agent directly — the trigger is `task_assigned`, which `decidesModelCall` already allows.
 */

import { and, eq, inArray, isNull } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { EventStore, tables, type Tx } from '@world-harness/events';
import { createTask } from '@world-harness/tasks';

import type { AlertView } from './alerts.js';

/** Task statuses that mean an investigation is still in flight. */
const UNFINISHED = [
  'proposed',
  'awaiting_approval',
  'queued',
  'dispatching',
  'running',
  'waiting_tool',
  'waiting_input',
  'verifying',
  'retry_wait',
  'blocked',
  'cancel_requested',
] as const;

const INVESTIGABLE = new Set(['warning', 'critical']);

/**
 * Which region an inspector task runs in.
 *
 * The review & optimisation region is the one whose declared purpose is "review task quality,
 * performance, cost, feedback and repeated errors". Its acceptance statement already requires
 * every optimisation to cite a failing sample, so an investigation belongs there rather than in
 * whichever region happens to be unhealthy.
 */
export const INSPECTOR_REGION_SLUG = 'review-optimization';

/** What an inspector may use. Reads only, plus the two records that make an investigation useful. */
export const INSPECTOR_CAPABILITIES: readonly string[] = [
  'archive.search.v1',
  'metrics.analyze.v1',
  'observation.read.v1',
  'action_candidate.create.v1',
];

export interface ProactiveOptions {
  readonly tenantId: string;
  /** Ceiling for each inspector task, in minor units. */
  readonly budgetMinor: number;
  /** At most this many tasks in one tick, so a burst of alerts does not become a burst of spend. */
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface ProactiveReport {
  readonly considered: number;
  readonly created: number;
  readonly task_ids: readonly string[];
  /** Why a candidate was not turned into work — the answer an operator would otherwise have to guess. */
  readonly skipped: readonly { readonly alert_id: string; readonly reason: string }[];
}

interface Candidate {
  readonly alert: AlertView;
  readonly regionId: string | null;
}

/**
 * Turn the open, non-informational alerts into inspector tasks.
 *
 * Runs inside the worker's transaction, so a task and the event that explains it commit together
 * (§7.3). A failure to create one task is reported, not thrown: one bad alert must not stop the
 * tick from handling the others.
 */
export async function raiseInspectorTasksForAlerts(
  tx: Tx,
  options: ProactiveOptions,
): Promise<ProactiveReport> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.min(options.limit ?? 3, 20);

  const alerts = await tx
    .select()
    .from(tables.auditAlerts)
    .where(
      and(
        eq(tables.auditAlerts.tenantId, options.tenantId),
        isNull(tables.auditAlerts.acknowledgedAt),
      ),
    )
    .orderBy(tables.auditAlerts.createdAt)
    .limit(100);

  const candidates: Candidate[] = [];
  const skipped: { alert_id: string; reason: string }[] = [];

  const [region] = await tx
    .select({ id: tables.regions.id })
    .from(tables.regions)
    .where(
      and(
        eq(tables.regions.tenantId, options.tenantId),
        eq(tables.regions.slug, INSPECTOR_REGION_SLUG),
      ),
    )
    .limit(1);

  for (const row of alerts) {
    const alert: AlertView = {
      alert_id: row.id,
      severity: row.severity as AlertView['severity'],
      category: row.category,
      summary: row.summary,
      evidence_ref: row.evidenceRef,
      acknowledged_at: row.acknowledgedAt?.toISOString() ?? null,
      acknowledged_by: row.acknowledgedBy,
      created_at: row.createdAt.toISOString(),
    };
    if (!INVESTIGABLE.has(alert.severity)) {
      skipped.push({
        alert_id: alert.alert_id,
        reason: `severity ${alert.severity} is informational`,
      });
      continue;
    }
    candidates.push({ alert, regionId: region?.id ?? null });
  }

  const created: string[] = [];
  for (const candidate of candidates.slice(0, limit)) {
    const { alert, regionId } = candidate;
    if (regionId === null) {
      skipped.push({
        alert_id: alert.alert_id,
        reason: `no region with slug ${INSPECTOR_REGION_SLUG} exists to investigate in`,
      });
      continue;
    }

    // One open task per alert. The alert id is part of the idempotency key, so a retried tick
    // cannot create a second investigation for the same condition.
    const existing = await tx
      .select({ id: tables.tasks.id })
      .from(tables.tasks)
      .where(
        and(
          eq(tables.tasks.tenantId, options.tenantId),
          eq(tables.tasks.createdBy, `alert:${alert.alert_id}`),
          inArray(tables.tasks.status, [...UNFINISHED]),
        ),
      )
      .limit(1);
    if (existing.length > 0) {
      skipped.push({
        alert_id: alert.alert_id,
        reason: `an inspector task is already open (${existing[0]!.id})`,
      });
      continue;
    }

    try {
      const result = await createTask(tx, {
        tenantId: options.tenantId,
        title: `调查告警：${alert.category}`,
        goal:
          `调查这条未处理的告警并给出结论。告警类别 ${alert.category}，摘要：${alert.summary}。` +
          `用 archive.search.v1 查这条告警相关的历史事件，用 metrics.analyze.v1 看窗口内的运行数字，` +
          `判断这是持续问题、一次性波动还是误报；如果是真问题，用 action_candidate.create.v1 记下证据。`,
        createdBy: `alert:${alert.alert_id}`,
        allowedRegions: [regionId],
        allowedCapabilities: [...INSPECTOR_CAPABILITIES],
        completionCriteria: [
          '已说明这条告警是持续问题、一次性波动还是误报',
          '结论引用了具体的数字或事件标识，而不是印象',
          '如果是真问题，已用 action_candidate.create.v1 记录证据与建议动作',
        ],
        budget: { max_model_cost: options.budgetMinor },
        idempotency: {
          key: `alert:${alert.alert_id}:investigate`,
          // The window is long because the condition is the same for as long as the alert is open;
          // the "already open" check above is what actually prevents a second investigation.
          windowSeconds: 86_400,
        },
        queue: true,
        nowMs,
      });

      // `createTask` also deduplicates on its own idempotency key, and a task that has already
      // finished is not "open" — so the check above lets the call through and the key turns it into
      // a no-op returning the same task id. Without this branch the function counted that as a new
      // investigation and appended the event on every tick: production wrote 3,083 duplicate
      // `alert.investigation_created` events in six hours, one per 15-second sweep per alert,
      // all of them pointing at a task that already existed.
      if (result.deduplicated) {
        skipped.push({
          alert_id: alert.alert_id,
          reason: `this alert was already investigated by task ${result.taskId}; the idempotency window has not elapsed`,
        });
        continue;
      }
      created.push(result.taskId);

      await new EventStore(tx).append(
        {
          tenant_id: options.tenantId,
          occurred_at: new Date(nowMs).toISOString(),
          received_at: new Date(nowMs).toISOString(),
          source: { kind: 'system', id: 'proactive-inspector' },
          subject: { kind: 'alert', id: alert.alert_id },
          task_id: result.taskId,
          sensitivity: 'internal',
          event_type: 'alert.investigation_created',
          data: {
            alert_id: alert.alert_id,
            category: alert.category,
            severity: alert.severity,
            task_id: result.taskId,
            region_id: regionId,
            budget_minor: options.budgetMinor,
          },
        },
        newId(nowMs),
      );
    } catch (err) {
      skipped.push({
        alert_id: alert.alert_id,
        reason: err instanceof Error ? err.message : 'the inspector task could not be created',
      });
    }
  }

  return { considered: candidates.length, created: created.length, task_ids: created, skipped };
}
