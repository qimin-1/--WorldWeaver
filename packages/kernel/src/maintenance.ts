/**
 * Daily operational check (WH-SPEC-001 §47.1).
 *
 * The spec lists the things that must be looked at every day. Some are database facts and are
 * checked here deterministically; others (backup restore date, certificate expiry, disk pressure)
 * live outside the database and are reported as `unknown` with the tool that *does* check them.
 * Reporting `unknown` is deliberate: a fabricated `ok` is worse than an explicit gap.
 */

import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';

import { tables, type Db, type Tx } from '@world-harness/events';

export type CheckStatus = 'ok' | 'warn' | 'unknown';

export interface DailyCheck {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  readonly value?: number;
}

export interface DailyCheckReport {
  readonly tenant_id: string;
  readonly generated_at: string;
  readonly checks: readonly DailyCheck[];
  readonly summary: { readonly ok: number; readonly warn: number; readonly unknown: number };
}

export interface WeeklyCheckReport {
  readonly tenant_id: string;
  readonly since: string;
  readonly failure_leaders: readonly { capability: string; failures: number }[];
  readonly retries: number;
  readonly user_feedback: number;
  readonly stale_knowledge: number;
  readonly stale_secret_grants: number;
  readonly dependency_advisories: 'unknown_external_check';
}

/** Weekly deterministic review facts (§47.2); dependency advisories stay explicitly external. */
export async function runWeeklyCheck(
  db: Db | Tx,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<WeeklyCheckReport> {
  const since = new Date(nowMs - 7 * 24 * 60 * 60 * 1000);
  const failures = await db
    .select({
      capability: tables.capabilities.name,
      failures: sql<string>`count(*)`,
    })
    .from(tables.toolOperations)
    .innerJoin(tables.capabilities, eq(tables.toolOperations.capabilityId, tables.capabilities.id))
    .where(
      and(
        eq(tables.toolOperations.tenantId, tenantId),
        eq(tables.toolOperations.status, 'failed'),
        sql`${tables.toolOperations.createdAt} >= ${since}`,
      ),
    )
    .groupBy(tables.capabilities.name)
    .orderBy(desc(sql`count(*)`), tables.capabilities.name)
    .limit(10);
  const [retryRows] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.taskAttempts)
    .where(
      and(
        eq(tables.taskAttempts.tenantId, tenantId),
        sql`${tables.taskAttempts.attemptNo} > 1`,
        sql`${tables.taskAttempts.createdAt} >= ${since}`,
      ),
    );
  const [feedbackRows] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.feedback)
    .where(
      and(eq(tables.feedback.tenantId, tenantId), sql`${tables.feedback.createdAt} >= ${since}`),
    );
  const [knowledgeRows] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.knowledgeItems)
    .where(
      and(
        eq(tables.knowledgeItems.tenantId, tenantId),
        sql`${tables.knowledgeItems.status} = 'published'`,
        sql`${tables.knowledgeItems.reviewDueAt} is not null`,
        lt(tables.knowledgeItems.reviewDueAt, new Date(nowMs)),
      ),
    );
  const [grantRows] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.secretGrants)
    .where(
      and(
        eq(tables.secretGrants.tenantId, tenantId),
        lt(tables.secretGrants.expiresAt, new Date(nowMs)),
      ),
    );
  return {
    tenant_id: tenantId,
    since: since.toISOString(),
    failure_leaders: failures.map((row) => ({
      capability: row.capability,
      failures: Number(row.failures),
    })),
    retries: Number(retryRows?.value ?? 0),
    user_feedback: Number(feedbackRows?.value ?? 0),
    stale_knowledge: Number(knowledgeRows?.value ?? 0),
    stale_secret_grants: Number(grantRows?.value ?? 0),
    dependency_advisories: 'unknown_external_check',
  };
}

export async function runDailyCheck(
  db: Db | Tx,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<DailyCheckReport> {
  const now = new Date(nowMs);
  const dayAgo = new Date(nowMs - 24 * 60 * 60 * 1000);
  const hourAgo = new Date(nowMs - 60 * 60 * 1000);

  // Only rows that have been waiting are a backlog. The worker publishes at the top of every
  // 15-second sweep and then writes new rows during the same sweep, so at the moment this check
  // runs there are almost always one or two unpublished rows that are simply waiting for the next
  // tick. Counting those made the check warn permanently in production: a healthy worker looked
  // like a dead one, the alert summary embedded the changing count, and every new count became a
  // fresh alert (the `(1)` and `(9)` pair in the audit log). Two minutes is eight sweeps — long
  // enough that ordinary in-flight rows are excluded, short enough to catch a stalled publisher.
  const backlogCutoff = new Date(nowMs - 2 * 60 * 1000);
  const [outboxRow] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.outbox)
    .where(
      and(
        eq(tables.outbox.tenantId, tenantId),
        isNull(tables.outbox.publishedAt),
        lt(tables.outbox.createdAt, backlogCutoff),
      ),
    );

  const [offlineNodes] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.nodes)
    .where(
      and(
        eq(tables.nodes.tenantId, tenantId),
        eq(tables.nodes.online, false),
        sql`${tables.nodes.status} <> 'revoked'`,
      ),
    );

  const [badRegions] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.regions)
    .where(
      and(
        eq(tables.regions.tenantId, tenantId),
        sql`${tables.regions.actualState} in ('degraded','paused','draining','failed','quarantined')`,
      ),
    );

  const [unknownTasks] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.status, 'result_unknown')));

  const [staleApprovals] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.approvals)
    .where(
      and(
        eq(tables.approvals.tenantId, tenantId),
        eq(tables.approvals.status, 'awaiting_user'),
        lt(tables.approvals.createdAt, hourAgo),
      ),
    );

  const [stuckLeases] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.toolLeases)
    .where(
      and(
        eq(tables.toolLeases.tenantId, tenantId),
        eq(tables.toolLeases.status, 'active'),
        lt(tables.toolLeases.expiresAt, now),
      ),
    );

  const [unknownOps] = await db
    .select({ value: sql<string>`count(*)` })
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, tenantId),
        eq(tables.toolOperations.status, 'unknown'),
      ),
    );

  const [spend] = await db
    .select({ value: sql<string>`coalesce(sum(${tables.usageLedger.costMinor}), 0)` })
    .from(tables.usageLedger)
    .where(
      and(
        eq(tables.usageLedger.tenantId, tenantId),
        sql`${tables.usageLedger.occurredAt} > ${dayAgo}`,
      ),
    );

  const checks: DailyCheck[] = [
    {
      name: 'outbox_backlog',
      status: Number(outboxRow?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'unpublished outbox rows; a persistent backlog means the worker is not running',
      value: Number(outboxRow?.value ?? 0),
    },
    {
      name: 'nodes_offline',
      status: Number(offlineNodes?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'enrolled nodes marked offline (last known state is retained)',
      value: Number(offlineNodes?.value ?? 0),
    },
    {
      name: 'regions_not_healthy',
      status: Number(badRegions?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'regions degraded, paused, draining, failed or quarantined',
      value: Number(badRegions?.value ?? 0),
    },
    {
      name: 'tasks_result_unknown',
      status: Number(unknownTasks?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'tasks whose external side effect needs reconciliation before any retry',
      value: Number(unknownTasks?.value ?? 0),
    },
    {
      name: 'approvals_waiting_over_1h',
      status: Number(staleApprovals?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'approvals awaiting a user for more than an hour',
      value: Number(staleApprovals?.value ?? 0),
    },
    {
      name: 'expired_leases_still_active',
      status: Number(stuckLeases?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'leases whose TTL elapsed but whose row still says active',
      value: Number(stuckLeases?.value ?? 0),
    },
    {
      name: 'tool_operations_unknown',
      status: Number(unknownOps?.value ?? 0) === 0 ? 'ok' : 'warn',
      detail: 'tool operations that must be reconciled with the provider',
      value: Number(unknownOps?.value ?? 0),
    },
    {
      name: 'model_spend_24h_minor',
      status: 'ok',
      detail: 'model spend in minor units over the last 24 hours (budget checks are per task)',
      value: Number(spend?.value ?? 0),
    },
    {
      name: 'projection_lag',
      status: 'ok',
      detail: 'projection is built on demand from events; there is no persistent lag to measure',
    },
    {
      name: 'database_backup',
      status: 'unknown',
      detail: 'verified by deploy/dr-drill.sh; the API does not read backup timestamps',
    },
    {
      name: 'certificate_expiry',
      status: 'unknown',
      detail: 'checked by the reverse proxy / certbot; not visible to the application',
    },
    {
      name: 'disk_pressure',
      status: 'unknown',
      detail: 'checked by the host monitoring agent; not visible to the application',
    },
  ];

  return {
    tenant_id: tenantId,
    generated_at: new Date(nowMs).toISOString(),
    checks,
    summary: {
      ok: checks.filter((check) => check.status === 'ok').length,
      warn: checks.filter((check) => check.status === 'warn').length,
      unknown: checks.filter((check) => check.status === 'unknown').length,
    },
  };
}
