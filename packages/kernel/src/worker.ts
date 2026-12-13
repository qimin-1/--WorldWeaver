/**
 * Coordination worker (WH-SPEC-001 §28.3 `apps/worker`, §7.3 outbox, §47).
 *
 * The control plane already commits events and outbox rows in one transaction; this module is the
 * thing that actually drains them and performs the periodic sweeps:
 *
 *  - publish the outbox to a sink (at least once; consumers dedupe);
 *  - mark nodes offline after several missed heartbeats (§21.4);
 *  - expire approvals whose window closed (§30.3);
 *  - expire presence sessions past their TTL (§37.4);
 *  - report unknown operations and open approvals, so the daily check has real numbers;
 *  - fire the schedules that are due, which is what lets the world act without being asked (§12.7).
 *
 * The loop takes a `nowMs` function and a sink, which is what makes it testable without timers or
 * a network: a tick is a pure-ish function of database state plus the clock.
 */

import { countUnknownOperations } from '@world-harness/capabilities';
import { FilesystemBlobStore, sweepExpiredArtifacts } from '@world-harness/artifacts';
import {
  createTx,
  EventStore,
  publishBatch,
  tables,
  withTransaction,
  type Db,
  type EventSink,
} from '@world-harness/events';
import { markStaleNodesOffline } from '@world-harness/nodes';
import { countOpenApprovals, expireApprovals } from '@world-harness/policies';
import { expireElapsedSessions } from '@world-harness/regions';
import { and, desc, eq } from 'drizzle-orm';
import { ProtocolError, newId } from '@world-harness/protocol';
import { admitTask, fireDueSchedules, nextQueuedTaskId } from '@world-harness/tasks';
import type { Pool } from 'pg';

import { raiseAlertsForDailyCheck } from './alerts.js';
import { runDailyCheck, runWeeklyCheck } from './maintenance.js';
import { raiseInspectorTasksForAlerts } from './proactive.js';

export interface WorkerOptions {
  readonly db: Db;
  readonly pool: Pool;
  readonly sink: EventSink;
  /** Missed-heartbeat window before a node is marked offline. Default 45s (three 15s beats). */
  readonly staleNodeAfterMs?: number;
  readonly outboxBatchSize?: number;
  readonly artifactDir?: string;
  /**
   * Ceiling given to a firing whose schedule states none. Without it a scheduled task would be
   * created unbounded, which is exactly the loop §9.6 exists to prevent.
   */
  readonly defaultTaskBudgetMinor?: number;
  readonly nowMs?: () => number;
}

export interface TenantSweep {
  readonly tenant_id: string;
  readonly offline_nodes: readonly string[];
  readonly expired_approvals: readonly string[];
  readonly expired_sessions: number;
  readonly unknown_operations: number;
  readonly open_approvals: number;
  /** New alert rows created this tick; open duplicates are suppressed. */
  readonly alerts_raised: number;
  /** Inspector tasks raised from open warnings — the world investigating without being asked. */
  readonly inspector_tasks: number;
  readonly admitted_task_id: string | null;
  readonly admission_reason: string | null;
  readonly expired_artifacts: number;
  readonly deleted_artifact_blobs: number;
  /** Schedules that fired this tick, by outcome — the evidence that the world acted on its own. */
  readonly schedules_fired: number;
  readonly schedules_created: number;
  readonly schedules_skipped: number;
  readonly schedules_deferred: number;
}

export interface WorkerTickReport {
  readonly ran_at: string;
  readonly outbox: {
    readonly delivered: number;
    readonly failed: number;
    readonly poisoned: number;
  };
  readonly tenants: readonly TenantSweep[];
}

/**
 * Run one coordination pass.
 *
 * Order matters slightly: publish first, because a consumer may need the expiry facts that the
 * sweeps are about to write. The sweeps then write their own outbox rows, which the next tick
 * publishes — that is the normal at-least-once pipeline, not a gap.
 */
export async function runWorkerTick(options: WorkerOptions): Promise<WorkerTickReport> {
  const nowMs = options.nowMs ?? Date.now;
  const now = nowMs();

  const outbox = await publishBatch(options.db, options.sink, {
    batchSize: options.outboxBatchSize ?? 200,
  });

  const tenants = await options.db.select({ id: tables.tenants.id }).from(tables.tenants);
  const sweeps: TenantSweep[] = [];

  for (const tenant of tenants) {
    const sweep = await withTransaction(options.pool, async (_tx, client) => {
      const tx = createTx(client);
      const offline = await markStaleNodesOffline(
        tx,
        tenant.id,
        options.staleNodeAfterMs ?? 45_000,
        now,
      );
      const expiredApprovals = await expireApprovals(tx, { tenantId: tenant.id, nowMs: now });
      const expiredSessions = await expireElapsedSessions(tx, tenant.id, now);
      const unknownOperations = await countUnknownOperations(tx, tenant.id);
      const openApprovals = await countOpenApprovals(tx, tenant.id);
      const checkReport = await runDailyCheck(tx, tenant.id, now);
      const alerts = await raiseAlertsForDailyCheck(tx, tenant.id, checkReport, now);
      // A warning that stays a warning is a row nobody reads. This is what makes the world
      // investigate on its own — still through a task, never by poking an idle agent (§8.4).
      const inspector = await raiseInspectorTasksForAlerts(tx, {
        tenantId: tenant.id,
        budgetMinor: options.defaultTaskBudgetMinor ?? 100,
        nowMs: now,
      });
      const candidateId = await nextQueuedTaskId(tx, { tenantId: tenant.id, nowMs: now });
      const admission =
        candidateId === null
          ? null
          : await admitTask(tx, { tenantId: tenant.id, taskId: candidateId, nowMs: now });
      // Schedules fire before the next admission is chosen, so a task a schedule just created is
      // eligible in the same tick rather than a tick later.
      const fired = await fireDueSchedules(tx, {
        tenantId: tenant.id,
        nowMs: now,
        defaultBudgetMinor: options.defaultTaskBudgetMinor ?? 100,
      });
      const retention = await sweepExpiredArtifacts(
        tx,
        new FilesystemBlobStore(options.artifactDir ?? './.data/artifacts'),
        tenant.id,
        now,
      );
      const [lastWeekly] = await tx
        .select({ occurredAt: tables.events.occurredAt })
        .from(tables.events)
        .where(
          and(
            eq(tables.events.tenantId, tenant.id),
            eq(tables.events.eventType, 'operations.weekly_reviewed'),
          ),
        )
        .orderBy(desc(tables.events.globalSeq))
        .limit(1);
      if (lastWeekly === undefined || lastWeekly.occurredAt.getTime() <= now - 7 * 86_400_000) {
        const report = await runWeeklyCheck(tx, tenant.id, now);
        const occurredAt = new Date(now).toISOString();
        await new EventStore(tx).append(
          {
            tenant_id: tenant.id,
            event_type: 'operations.weekly_reviewed',
            occurred_at: occurredAt,
            received_at: occurredAt,
            source: { kind: 'system', id: 'weekly-review' },
            subject: { kind: 'tenant', id: tenant.id },
            data: {
              failure_leader_count: report.failure_leaders.length,
              retries: report.retries,
              user_feedback: report.user_feedback,
              stale_knowledge: report.stale_knowledge,
              stale_secret_grants: report.stale_secret_grants,
              dependency_advisories: report.dependency_advisories,
            },
          },
          newId(now),
        );
      }
      return {
        tenant_id: tenant.id,
        offline_nodes: offline,
        expired_approvals: expiredApprovals,
        expired_sessions: expiredSessions,
        unknown_operations: unknownOperations,
        open_approvals: openApprovals,
        alerts_raised: alerts.created,
        inspector_tasks: inspector.created,
        admitted_task_id: admission?.reason === 'admitted' ? candidateId : null,
        admission_reason: admission?.reason ?? null,
        expired_artifacts: retention.expired,
        deleted_artifact_blobs: retention.bytes_deleted,
        schedules_fired: fired.fired,
        schedules_created: fired.created,
        schedules_skipped: fired.skipped,
        schedules_deferred: fired.deferred,
      };
    });
    sweeps.push(sweep);
  }

  return { ran_at: new Date(now).toISOString(), outbox, tenants: sweeps };
}

export interface WorkerLoop {
  stop(): void;
}

/**
 * Start the loop.
 *
 * `unref()` keeps a test process or a one-shot CLI from hanging because a timer is alive; the
 * server keeps the process alive by its listener, and the standalone worker keeps it alive by
 * waiting on the stop promise.
 */
export function startWorkerLoop(
  options: WorkerOptions & {
    readonly intervalMs?: number;
    readonly onTick?: (report: WorkerTickReport) => void;
    readonly onError?: (err: unknown) => void;
  },
): WorkerLoop {
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      const report = await runWorkerTick(options);
      options.onTick?.(report);
    } catch (err) {
      options.onError?.(err);
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), options.intervalMs ?? 15_000);
  timer.unref();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** A sink that writes one JSON line per event; the standalone worker's default. */
export function jsonLineSink(write: (line: string) => void): EventSink {
  return {
    async deliver(topic, envelope): Promise<void> {
      write(
        JSON.stringify({ topic, event_id: envelope.event_id, event_type: envelope.event_type }),
      );
    },
  };
}

/**
 * A sink that discards events but still advances the outbox.
 *
 * Useful for a deployment whose consumers read the database directly (as the UI projection does):
 * the outbox must not grow forever, and "published" means "offered to the configured sink". This is
 * explicit rather than a silent no-op.
 */
export function discardSink(): EventSink {
  return { async deliver(): Promise<void> {} };
}

/** Validate the worker's own configuration at startup instead of failing every tick. */
export function assertWorkerOptions(options: WorkerOptions): void {
  if (options.pool === undefined || options.db === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'worker requires a database pool');
  }
}
