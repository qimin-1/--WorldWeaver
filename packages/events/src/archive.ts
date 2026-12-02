/**
 * Archive reads (WH-SPEC-001 §15, §29.2 `/archive/*`).
 *
 * The archive is append-only, so a "query" here is always a cursor walk over facts. Two rules:
 *
 *  - **Permission filtering happens in the query.** A viewer who may not see `sensitive` events
 *    must not receive them and then have them hidden in the UI; the row never leaves the database.
 *  - **Pagination is by `global_seq`.** The per-aggregate `sequence` cannot order a mixed stream,
 *    and offset pagination would skip rows when new facts arrive mid-walk.
 */

import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';

import { SENSITIVITY_RANK, type Sensitivity } from '@world-harness/protocol';
import { tables, type Db } from '@world-harness/events';

export interface ArchiveQuery {
  /** Exclusive cursor: return events with `global_seq > after`. */
  readonly after?: number;
  readonly limit?: number;
  readonly aggregateType?: string;
  readonly aggregateId?: string;
  readonly eventType?: string;
  readonly taskId?: string;
  readonly maxSensitivity?: Sensitivity;
}

export interface ArchiveEventView {
  readonly global_seq: number;
  readonly event_id: string;
  readonly event_type: string;
  readonly event_version: number;
  readonly spec_version: string;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly sequence: number;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly recorded_at: string;
  readonly source: { readonly kind: string; readonly id: string; readonly node_id: string | null };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly sensitivity: Sensitivity;
  readonly data: Record<string, unknown>;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly trace_id: string | null;
  readonly integrity: { readonly previous_hash: string | null; readonly hash: string | null };
}

function toView(row: typeof tables.events.$inferSelect): ArchiveEventView {
  return {
    global_seq: Number(row.globalSeq),
    event_id: row.eventId,
    event_type: row.eventType,
    event_version: row.eventVersion,
    spec_version: row.specVersion,
    aggregate_type: row.aggregateType,
    aggregate_id: row.aggregateId,
    sequence: Number(row.sequence),
    occurred_at: row.occurredAt.toISOString(),
    received_at: row.receivedAt.toISOString(),
    recorded_at: row.recordedAt.toISOString(),
    source: { kind: row.sourceKind, id: row.sourceId, node_id: row.nodeId },
    subject: { kind: row.subjectKind, id: row.subjectId },
    sensitivity: row.sensitivity as Sensitivity,
    data: row.data as Record<string, unknown>,
    task_id: row.taskId,
    attempt_id: row.attemptId,
    trace_id: row.traceId,
    integrity: { previous_hash: row.previousHash, hash: row.hash },
  };
}

export async function listArchiveEvents(
  db: Db,
  tenantId: string,
  query: ArchiveQuery = {},
): Promise<{ readonly events: readonly ArchiveEventView[]; readonly next_cursor: number | null }> {
  const limit = Math.min(query.limit ?? 100, 500);
  const conditions = [eq(tables.events.tenantId, tenantId)];
  if (query.after !== undefined) {
    conditions.push(gt(tables.events.globalSeq, query.after));
  }
  if (query.aggregateType !== undefined) {
    conditions.push(eq(tables.events.aggregateType, query.aggregateType));
  }
  if (query.aggregateId !== undefined) {
    conditions.push(eq(tables.events.aggregateId, query.aggregateId));
  }
  if (query.eventType !== undefined) {
    conditions.push(eq(tables.events.eventType, query.eventType));
  }
  if (query.taskId !== undefined) {
    conditions.push(eq(tables.events.taskId, query.taskId));
  }
  if (query.maxSensitivity !== undefined) {
    const maxSensitivity = query.maxSensitivity;
    const allowed = (Object.keys(SENSITIVITY_RANK) as Sensitivity[]).filter(
      (level) => SENSITIVITY_RANK[level] <= SENSITIVITY_RANK[maxSensitivity],
    );
    conditions.push(inArray(tables.events.sensitivity, allowed));
  }

  // Fetch one extra to decide whether a next page exists without a second count query.
  const rows = await db
    .select()
    .from(tables.events)
    .where(and(...conditions))
    .orderBy(asc(tables.events.globalSeq))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return {
    events: page.map(toView),
    next_cursor: rows.length > limit ? Number(page[page.length - 1]?.globalSeq ?? 0) : null,
  };
}

export async function getArchiveEvent(
  db: Db,
  tenantId: string,
  eventId: string,
): Promise<ArchiveEventView | null> {
  const rows = await db
    .select()
    .from(tables.events)
    .where(and(eq(tables.events.tenantId, tenantId), eq(tables.events.eventId, eventId)))
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

export interface ArchiveCounts {
  readonly total: number;
  readonly by_type: Readonly<Record<string, number>>;
}

/** Event counts by type, for the archive panel and the daily check. */
export async function countArchiveEvents(tx: Db, tenantId: string): Promise<ArchiveCounts> {
  const rows = await tx
    .select({ eventType: tables.events.eventType, count: sql<string>`count(*)` })
    .from(tables.events)
    .where(eq(tables.events.tenantId, tenantId))
    .groupBy(tables.events.eventType);

  const byType: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    const count = Number(row.count);
    byType[row.eventType] = count;
    total += count;
  }
  return { total, by_type: byType };
}
