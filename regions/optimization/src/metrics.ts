/**
 * Daily metrics for the review region (§13.4, §49.18).
 *
 * The numbers come from the fact tables, not from an agent's summary. Each is a bounded query over
 * a time window, and the result records the window so a reader can tell what it covers.
 *
 * The region's rule about summaries applies here too: this is the raw material a summary is built
 * from, and a summary never replaces it (§33.3).
 */

import { and, count, eq, gte, sql } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';

export interface MetricsSnapshot {
  readonly window: { readonly since: string; readonly until: string };
  readonly tasks: {
    readonly total: number;
    readonly by_status: Readonly<Record<string, number>>;
    readonly succeeded: number;
    readonly failed: number;
    readonly result_unknown: number;
    readonly cancelled: number;
  };
  readonly retries: number;
  readonly lease_conflicts: number;
  readonly spent_model_minor: number;
  readonly feedback: Readonly<Record<string, number>>;
  readonly failure_rate: number;
}

export async function collectMetrics(
  db: Db,
  input: { readonly tenantId: string; readonly sinceMs: number; readonly nowMs: number },
): Promise<MetricsSnapshot> {
  const since = new Date(input.sinceMs);
  const until = new Date(input.nowMs);

  const taskRows = await db
    .select({
      status: tables.tasks.status,
      total: count(),
      spent: sql<string>`coalesce(sum(${tables.tasks.spentModelMinor}), 0)`,
    })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), gte(tables.tasks.createdAt, since)))
    .groupBy(tables.tasks.status);

  const byStatus: Record<string, number> = {};
  let total = 0;
  let spent = 0;
  for (const row of taskRows) {
    byStatus[row.status] = Number(row.total);
    total += Number(row.total);
    spent += Number(row.spent);
  }

  const attemptRows = await db
    .select({ retried: count() })
    .from(tables.taskAttempts)
    .where(
      and(
        eq(tables.taskAttempts.tenantId, input.tenantId),
        gte(tables.taskAttempts.createdAt, since),
        sql`${tables.taskAttempts.attemptNo} > 1`,
      ),
    );

  // A lease conflict is recorded as an event, not a counter; the audit trail is the source.
  const conflictRows = await db
    .select({ total: count() })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.tenantId, input.tenantId),
        eq(tables.events.eventType, 'tool.lease_waiting'),
        gte(tables.events.recordedAt, since),
      ),
    );

  const feedbackRows = await db
    .select({ kind: tables.feedback.kind, total: count() })
    .from(tables.feedback)
    .where(and(eq(tables.feedback.tenantId, input.tenantId), gte(tables.feedback.createdAt, since)))
    .groupBy(tables.feedback.kind);

  const feedback: Record<string, number> = {};
  for (const row of feedbackRows) feedback[row.kind] = Number(row.total);

  const succeeded = byStatus['succeeded'] ?? 0;
  const failed = byStatus['failed'] ?? 0;
  const resultUnknown = byStatus['result_unknown'] ?? 0;
  const cancelled = byStatus['cancelled'] ?? 0;
  const finished = succeeded + failed + resultUnknown + cancelled;

  return {
    window: { since: since.toISOString(), until: until.toISOString() },
    tasks: {
      total,
      by_status: byStatus,
      succeeded,
      failed,
      result_unknown: resultUnknown,
      cancelled,
    },
    retries: Number(attemptRows[0]?.retried ?? 0),
    lease_conflicts: Number(conflictRows[0]?.total ?? 0),
    spent_model_minor: spent,
    feedback,
    // Unknown outcomes are counted in the denominator: an action whose result nobody knows is not
    // a success, and excluding it would make the rate look better than the system is.
    failure_rate:
      finished === 0 ? 0 : Math.round(((failed + resultUnknown) / finished) * 1000) / 10,
  };
}
