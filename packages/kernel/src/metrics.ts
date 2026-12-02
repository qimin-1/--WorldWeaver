/**
 * Operational metrics (WH-SPEC-001 §33.2).
 *
 * These are the numbers an operator needs before a dashboard exists: queue state, result-unknown
 * work, approvals waiting, node presence, region health, outbox backlog and model spend. They are
 * derived from the same tables the rest of the system uses, so a metric cannot disagree with the
 * state it describes.
 *
 * This is deliberately a JSON snapshot, not a Prometheus exposition: the deployment can scrape it
 * through an authenticated adapter, and the console can render it without a second metrics store.
 * Adding a Prometheus text formatter later is a presentation change, not a data change.
 */

import { and, eq, isNull, sql } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';

export interface MetricsSnapshot {
  readonly generated_at: string;
  readonly tasks_by_status: Readonly<Record<string, number>>;
  readonly approvals_waiting: number;
  readonly approvals_expired_24h: number;
  readonly nodes: { readonly online: number; readonly offline: number; readonly revoked: number };
  readonly regions_by_state: Readonly<Record<string, number>>;
  readonly outbox_pending: number;
  readonly tool_operations_unknown: number;
  readonly events_total: number;
  readonly model_spend_24h_minor: number;
  readonly open_alerts: number;
}

export async function collectMetrics(
  db: Db,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<MetricsSnapshot> {
  const dayAgo = new Date(nowMs - 24 * 60 * 60 * 1000);

  const [
    taskRows,
    approvalRow,
    expiredApprovalRow,
    nodeRows,
    regionRows,
    outboxRow,
    opRow,
    eventRow,
    spendRow,
    alertRow,
  ] = await Promise.all([
    db
      .select({ status: tables.tasks.status, count: sql<string>`count(*)` })
      .from(tables.tasks)
      .where(eq(tables.tasks.tenantId, tenantId))
      .groupBy(tables.tasks.status),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.approvals)
      .where(
        and(eq(tables.approvals.tenantId, tenantId), eq(tables.approvals.status, 'awaiting_user')),
      ),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.approvals)
      .where(
        and(
          eq(tables.approvals.tenantId, tenantId),
          eq(tables.approvals.status, 'expired'),
          sql`${tables.approvals.updatedAt} > ${dayAgo}`,
        ),
      ),
    db
      .select({ status: tables.nodes.status, count: sql<string>`count(*)` })
      .from(tables.nodes)
      .where(eq(tables.nodes.tenantId, tenantId))
      .groupBy(tables.nodes.status),
    db
      .select({ state: tables.regions.actualState, count: sql<string>`count(*)` })
      .from(tables.regions)
      .where(eq(tables.regions.tenantId, tenantId))
      .groupBy(tables.regions.actualState),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.outbox)
      .where(and(eq(tables.outbox.tenantId, tenantId), sql`${tables.outbox.publishedAt} is null`)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.toolOperations)
      .where(
        and(
          eq(tables.toolOperations.tenantId, tenantId),
          eq(tables.toolOperations.status, 'unknown'),
        ),
      ),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId)),
    db
      .select({ spend: sql<string>`coalesce(sum(${tables.usageLedger.costMinor}), 0)` })
      .from(tables.usageLedger)
      .where(
        and(
          eq(tables.usageLedger.tenantId, tenantId),
          sql`${tables.usageLedger.occurredAt} > ${dayAgo}`,
        ),
      ),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.auditAlerts)
      .where(
        and(eq(tables.auditAlerts.tenantId, tenantId), isNull(tables.auditAlerts.acknowledgedAt)),
      ),
  ]);

  const tasksByStatus: Record<string, number> = {};
  for (const row of taskRows) tasksByStatus[row.status] = Number(row.count);

  const regionsByState: Record<string, number> = {};
  for (const row of regionRows) regionsByState[row.state] = Number(row.count);

  const nodeCount = (statuses: readonly string[]): number =>
    nodeRows
      .filter((row) => statuses.includes(row.status))
      .reduce((sum, row) => sum + Number(row.count), 0);

  return {
    generated_at: new Date(nowMs).toISOString(),
    tasks_by_status: tasksByStatus,
    approvals_waiting: Number(approvalRow[0]?.count ?? 0),
    approvals_expired_24h: Number(expiredApprovalRow[0]?.count ?? 0),
    nodes: {
      online: nodeCount(['active', 'degraded']),
      offline: nodeCount(['offline']),
      revoked: nodeCount(['revoked', 'quarantined']),
    },
    regions_by_state: regionsByState,
    outbox_pending: Number(outboxRow[0]?.count ?? 0),
    tool_operations_unknown: Number(opRow[0]?.count ?? 0),
    events_total: Number(eventRow[0]?.count ?? 0),
    model_spend_24h_minor: Number(spendRow[0]?.spend ?? 0),
    open_alerts: Number(alertRow[0]?.count ?? 0),
  };
}
