/**
 * Operational alerts (WH-SPEC-001 §33.3).
 *
 * The rule that shapes this module: **the reviewed agent does not close its own alert.** Closing is
 * a user action recorded with `acknowledged_by`; an `agent:*` principal is refused. Alerts are
 * deduplicated while open by their identity — the `evidenceRef` when the caller supplies one, the
 * summary otherwise — so a daily check that keeps finding the same condition does not create one
 * row per tick. The summary alone is a poor identity: it embeds whatever number the check measured,
 * so a backlog that moves from 1 to 9 reads as a new condition and raises a second alert for the
 * same thing. `evidenceRef` names the condition, not its current magnitude.
 *
 * Severity follows §33.3:
 *  - `info`: a degradation worth seeing, no immediate action;
 *  - `warning`: persistent task failure, node offline, stale data;
 *  - `critical`: suspected key leak, privilege success, audit gap, unknown payment, failed global
 *    stop. Nothing in the routine daily check should silently become `info` when it is critical.
 */

import { and, desc, eq, isNull, sql } from 'drizzle-orm';

import { newId, ProtocolError } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

import type { DailyCheckReport } from './maintenance.js';

export type AlertSeverity = 'info' | 'warning' | 'critical';

const SEVERITIES: readonly AlertSeverity[] = ['info', 'warning', 'critical'];

export interface AlertInput {
  readonly tenantId: string;
  readonly severity: AlertSeverity;
  readonly category: string;
  readonly summary: string;
  readonly evidenceRef?: string | null;
  readonly nowMs?: number;
}

export interface AlertView {
  readonly alert_id: string;
  readonly severity: AlertSeverity;
  readonly category: string;
  readonly summary: string;
  readonly evidence_ref: string | null;
  readonly acknowledged_at: string | null;
  readonly acknowledged_by: string | null;
  readonly created_at: string;
}

function toView(row: typeof tables.auditAlerts.$inferSelect): AlertView {
  return {
    alert_id: row.id,
    severity: row.severity as AlertSeverity,
    category: row.category,
    summary: row.summary,
    evidence_ref: row.evidenceRef,
    acknowledged_at: row.acknowledgedAt?.toISOString() ?? null,
    acknowledged_by: row.acknowledgedBy,
    created_at: row.createdAt.toISOString(),
  };
}

export async function raiseAlert(
  tx: Tx,
  input: AlertInput,
): Promise<{ readonly alert: AlertView; readonly created: boolean }> {
  if (!SEVERITIES.includes(input.severity)) {
    throw new ProtocolError('VALIDATION_FAILED', `unknown alert severity ${input.severity}`);
  }
  if (input.category.trim().length === 0 || input.summary.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an alert needs a category and a summary');
  }

  // The same condition must not re-alert just because the number it reports moved. `evidenceRef`
  // identifies the condition; the summary is only a fallback for callers that have no reference.
  const identity =
    typeof input.evidenceRef === 'string' && input.evidenceRef.trim().length > 0
      ? eq(tables.auditAlerts.evidenceRef, input.evidenceRef)
      : eq(tables.auditAlerts.summary, input.summary);

  const existing = await tx
    .select()
    .from(tables.auditAlerts)
    .where(
      and(
        eq(tables.auditAlerts.tenantId, input.tenantId),
        eq(tables.auditAlerts.category, input.category),
        identity,
        isNull(tables.auditAlerts.acknowledgedAt),
      ),
    )
    .limit(1);
  if (existing[0] !== undefined) {
    return { alert: toView(existing[0]), created: false };
  }

  const nowMs = input.nowMs ?? Date.now();
  const id = newId(nowMs);
  const [row] = await tx
    .insert(tables.auditAlerts)
    .values({
      id,
      tenantId: input.tenantId,
      severity: input.severity,
      category: input.category,
      summary: input.summary,
      evidenceRef: input.evidenceRef ?? null,
    })
    .returning();

  return { alert: toView(row!), created: true };
}

export async function listAlerts(
  db: Db | Tx,
  tenantId: string,
  options: { readonly openOnly?: boolean; readonly limit?: number } = {},
): Promise<readonly AlertView[]> {
  const where =
    options.openOnly === true
      ? and(eq(tables.auditAlerts.tenantId, tenantId), isNull(tables.auditAlerts.acknowledgedAt))
      : eq(tables.auditAlerts.tenantId, tenantId);

  const rows = await db
    .select()
    .from(tables.auditAlerts)
    .where(where)
    .orderBy(desc(tables.auditAlerts.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));
  return rows.map(toView);
}

/**
 * Acknowledge one alert.
 *
 * `actor` must be a user principal; the review/optimisation agent is exactly the party that must
 * not clear the evidence it is being reviewed for.
 */
export async function acknowledgeAlert(
  tx: Tx,
  tenantId: string,
  alertId: string,
  actor: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (actor.startsWith('agent:')) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'an agent may not acknowledge an alert about its own behaviour (§33.3)',
      { details: { actor } },
    );
  }
  if (actor.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an acknowledgement needs an actor');
  }

  const rows = await tx
    .update(tables.auditAlerts)
    .set({ acknowledgedAt: new Date(nowMs), acknowledgedBy: actor })
    .where(
      and(
        eq(tables.auditAlerts.tenantId, tenantId),
        eq(tables.auditAlerts.id, alertId),
        isNull(tables.auditAlerts.acknowledgedAt),
      ),
    )
    .returning({ id: tables.auditAlerts.id });
  return rows.length > 0;
}

/** Mapping from a daily-check warning to the alert severity §33.3 assigns it. */
function severityForCheck(name: string): AlertSeverity {
  switch (name) {
    case 'tasks_result_unknown':
    case 'tool_operations_unknown':
    case 'expired_leases_still_active':
      return 'warning';
    case 'approvals_waiting_over_1h':
      return 'info';
    case 'outbox_backlog':
    case 'nodes_offline':
    case 'regions_not_healthy':
      return 'warning';
    default:
      return 'info';
  }
}

/**
 * Raise alerts for every warning in a daily-check report.
 *
 * Open duplicates are suppressed by `raiseAlert`; that is what lets the worker run this every tick
 * without producing a row storm.
 */
export async function raiseAlertsForDailyCheck(
  tx: Tx,
  tenantId: string,
  report: DailyCheckReport,
  nowMs: number = Date.now(),
): Promise<{ readonly created: number; readonly existing: number }> {
  let created = 0;
  let existing = 0;
  for (const check of report.checks) {
    if (check.status !== 'warn') continue;
    const result = await raiseAlert(tx, {
      tenantId,
      severity: severityForCheck(check.name),
      category: `daily_check.${check.name}`,
      summary: `${check.detail} (${check.value ?? 'n/a'})`,
      evidenceRef: `check:${check.name}`,
      nowMs,
    });
    if (result.created) created += 1;
    else existing += 1;
  }
  return { created, existing };
}

/** Count of open alerts, for the metrics snapshot. */
export async function countOpenAlerts(tx: Db | Tx, tenantId: string): Promise<number> {
  const rows = await tx
    .select({ value: sql<string>`count(*)` })
    .from(tables.auditAlerts)
    .where(
      and(eq(tables.auditAlerts.tenantId, tenantId), isNull(tables.auditAlerts.acknowledgedAt)),
    );
  return Number(rows[0]?.value ?? 0);
}
