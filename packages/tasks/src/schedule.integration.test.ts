/**
 * Schedules against real PostgreSQL (WH-SPEC-001 §12.7).
 *
 * A scheduler's failures are almost never in the happy path: they are in what happens when two
 * workers see the same due instant, when the worker was down for an hour, when the previous
 * firing has not finished, and when a budget would be exceeded. Those are the cases here, and
 * every one of them is asserted against the database rather than against a mock — the unique
 * index on (schedule, due_at) is the thing under test.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
  type Tx,
} from '@world-harness/events';

import {
  createSchedule,
  fireDueSchedules,
  getSchedule,
  listScheduleRuns,
  pauseSchedule,
  resumeSchedule,
  unfinishedTasksOf,
  type CreateScheduleInput,
} from './schedule.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const MINUTE = 60_000;
const BASE = Date.parse('2026-12-05T09:00:00.000Z');

describe.skipIf(!hasTestDatabase)('schedules (§12.7)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let regionId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 6 });
    db = createDb(pool);
  });

  afterAll(async () => {
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    tenantId = newId();
    regionId = newId();
    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `sched-${tenantId.slice(0, 8)}`,
      displayName: 'Schedule tests',
    });
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: 'ops',
      displayName: '运维区',
      // The database allows only device | service | virtual; a schedule does not care which.
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
    });
  });

  /**
   * A valid schedule by default, cron-based.
   *
   * The two clocks are mutually exclusive — the database refuses both and the domain refuses
   * neither — so naming `intervalMinutes` in an override must also drop the default `cron`. A
   * helper that left both in place would make every interval test fail with a validation error
   * that says nothing about the behaviour under test.
   */
  function input(overrides: Partial<CreateScheduleInput> = {}): CreateScheduleInput {
    const base: CreateScheduleInput = {
      tenantId,
      slug: 'daily-report',
      title: '每日巡检',
      goal: '读取服务器负载并报告',
      completionCriteria: ['负载已读取并在回答中报告'],
      allowedRegions: [regionId],
      allowedCapabilities: ['server.metrics.read.v1'],
      cron: '0 9 * * *',
      timezone: 'UTC',
      createdBy: 'operator-1',
      nowMs: BASE,
    };
    const merged = { ...base, ...overrides };
    if ('intervalMinutes' in overrides && overrides.intervalMinutes !== undefined) {
      return { ...merged, cron: null };
    }
    return merged;
  }

  const tx = <T>(body: (tx: Tx) => Promise<T>): Promise<T> =>
    withTransaction(pool, async (_tx, client) => body(createTx(client)));

  async function tasksOf(scheduleId: string): Promise<readonly { id: string; status: string }[]> {
    const rows = await db
      .select({ id: tables.tasks.id, status: tables.tasks.status })
      .from(tables.tasks)
      .where(eq(tables.tasks.createdBy, `schedule:${scheduleId}`));
    return rows;
  }

  it('refuses a schedule that cannot be evaluated, before anything is stored', async () => {
    await expect(
      tx((t) => createSchedule(t, input({ cron: null, intervalMinutes: null }))),
    ).rejects.toThrow(/exactly one of cron and interval_minutes/);
    await expect(tx((t) => createSchedule(t, input({ cron: 'not a cron' })))).rejects.toThrow(
      /not a value|cron/,
    );
    await expect(tx((t) => createSchedule(t, input({ timezone: 'Nowhere/Land' })))).rejects.toThrow(
      /IANA/,
    );
    await expect(tx((t) => createSchedule(t, input({ completionCriteria: [] })))).rejects.toThrow(
      /completion criterion/,
    );
    await expect(tx((t) => createSchedule(t, input({ allowedRegions: [] })))).rejects.toThrow(
      /allowed region/,
    );
    await expect(tx((t) => createSchedule(t, input({ slug: 'Bad Slug' })))).rejects.toThrow(/slug/);
    await expect(tx((t) => createSchedule(t, input({ budgetMinor: -1 })))).rejects.toThrow(
      /budget_minor/,
    );

    const rows = await db
      .select()
      .from(tables.schedules)
      .where(eq(tables.schedules.tenantId, tenantId));
    expect(rows).toHaveLength(0);
  });

  it('stores a schedule with its first due time computed from its own timezone', async () => {
    const schedule = await tx((t) => createSchedule(t, input()));
    expect(schedule.status).toBe('active');
    expect(schedule.next_run_at).toBe('2026-12-06T09:00:00.000Z');
    expect(schedule.run_count).toBe(0);

    // Same expression, another zone: 09:00 Shanghai is 01:00 UTC.
    const shanghai = await tx((t) =>
      createSchedule(t, input({ slug: 'shanghai-report', timezone: 'Asia/Shanghai' })),
    );
    expect(shanghai.next_run_at).toBe('2026-12-06T01:00:00.000Z');
  });

  it('does not fire a schedule created for later', async () => {
    await tx((t) => createSchedule(t, input({ startsAt: BASE + 60 * MINUTE })));
    const report = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 30 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(report.fired).toBe(0);
    // Filtered by tenant: other test files write tasks into the same database, so an unfiltered
    // count would assert on whatever they left behind.
    expect(
      await db.select().from(tables.tasks).where(eq(tables.tasks.tenantId, tenantId)),
    ).toHaveLength(0);
  });

  it('fires once at the due instant and creates a queued task with a budget', async () => {
    const schedule = await tx((t) => createSchedule(t, input({ budgetMinor: 25 })));
    const report = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 24 * 60 * MINUTE, defaultBudgetMinor: 100 }),
    );

    expect(report).toMatchObject({ fired: 1, created: 1, skipped: 0, failed: 0 });
    const created = await tasksOf(schedule.schedule_id);
    expect(created).toHaveLength(1);

    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, created[0]!.id));
    expect(task).toMatchObject({
      status: 'queued',
      title: '每日巡检',
      allowedRegions: [regionId],
      allowedCapabilities: ['server.metrics.read.v1'],
      budget: { max_model_cost: 25 },
    });

    const after = await getSchedule(db, tenantId, schedule.schedule_id);
    expect(after?.run_count).toBe(1);
    expect(after?.last_outcome).toBe('created');
    expect(after?.last_task_id).toBe(created[0]!.id);
    // The next due time is the following day, not the same instant.
    expect(after?.next_run_at).toBe('2026-12-07T09:00:00.000Z');

    const runs = await listScheduleRuns(db, tenantId, schedule.schedule_id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: 'created', task_id: created[0]!.id });
  });

  it('creates no second task when the same due instant is seen twice', async () => {
    const schedule = await tx((t) => createSchedule(t, input()));
    const nowMs = BASE + 24 * 60 * MINUTE;

    const first = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs, defaultBudgetMinor: 100 }),
    );
    expect(first.created).toBe(1);

    // Force the row back to the spent due instant, as a second worker with a stale read would.
    await db
      .update(tables.schedules)
      .set({ nextRunAt: new Date(nowMs) })
      .where(eq(tables.schedules.id, schedule.schedule_id));
    const second = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: nowMs + 1000, defaultBudgetMinor: 100 }),
    );

    expect(second.fired).toBe(0);
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(1);
    expect(await listScheduleRuns(db, tenantId, schedule.schedule_id)).toHaveLength(1);
  });

  it('abandons a missed firing instead of replaying the backlog', async () => {
    const schedule = await tx((t) => createSchedule(t, input({ intervalMinutes: 5 })));
    // Three hours later: thirty-six firings were missed while nothing was running.
    const nowMs = BASE + 180 * MINUTE;
    const report = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs, defaultBudgetMinor: 100 }),
    );

    expect(report.created).toBe(0);
    expect(report.skipped).toBe(1);
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(0);

    const runs = await listScheduleRuns(db, tenantId, schedule.schedule_id);
    expect(runs[0]?.outcome).toBe('skipped_missed');
    // The next due time is one interval from now, not one interval from the missed instant.
    const after = await getSchedule(db, tenantId, schedule.schedule_id);
    expect(after?.next_run_at).toBe(new Date(nowMs + 5 * MINUTE).toISOString());
  });

  it('fires a missed instant exactly once when catch-up is asked for', async () => {
    const schedule = await tx((t) =>
      createSchedule(t, input({ intervalMinutes: 5, catchUp: 'catch_up_once' })),
    );
    const nowMs = BASE + 180 * MINUTE;
    const report = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs, defaultBudgetMinor: 100 }),
    );

    expect(report.created).toBe(1);
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(1);
    // One firing, not thirty-six: the next due time jumps past the whole backlog.
    const after = await getSchedule(db, tenantId, schedule.schedule_id);
    expect(after?.next_run_at).toBe(new Date(nowMs + 5 * MINUTE).toISOString());
  });

  it('skips a firing whose previous task has not finished, and says so', async () => {
    const schedule = await tx((t) => createSchedule(t, input({ intervalMinutes: 5 })));
    const first = BASE + 5 * MINUTE;
    await tx((t) => fireDueSchedules(t, { tenantId, nowMs: first, defaultBudgetMinor: 100 }));
    const created = await tasksOf(schedule.schedule_id);
    expect(created).toHaveLength(1);

    // The task is still queued five minutes later.
    const second = BASE + 10 * MINUTE;
    const report = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: second, defaultBudgetMinor: 100 }),
    );
    expect(report).toMatchObject({ created: 0, skipped: 1 });
    const runs = await listScheduleRuns(db, tenantId, schedule.schedule_id);
    expect(runs[0]?.outcome).toBe('skipped_overlap');
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(1);

    // `unfinished` is what the console shows for "what is this schedule waiting on".
    expect(await unfinishedTasksOf(db, tenantId, schedule.schedule_id)).toEqual([
      expect.objectContaining({ task_id: created[0]!.id, status: 'queued' }),
    ]);
  });

  it('defers instead of refusing when the policy is queue_one', async () => {
    const schedule = await tx((t) =>
      createSchedule(t, input({ intervalMinutes: 5, overlapPolicy: 'queue_one' })),
    );
    await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 5 * MINUTE, defaultBudgetMinor: 100 }),
    );
    const deferred = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 10 * MINUTE, defaultBudgetMinor: 100 }),
    );

    expect(deferred).toMatchObject({ deferred: 1, fired: 0, created: 0 });
    // The due instant is left alone, so the firing is still waiting rather than lost.
    const after = await getSchedule(db, tenantId, schedule.schedule_id);
    expect(after?.next_run_at).toBe(new Date(BASE + 10 * MINUTE).toISOString());
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(1);

    // Once the previous task finishes, the waiting firing happens.
    await db
      .update(tables.tasks)
      .set({ status: 'succeeded' })
      .where(eq(tables.tasks.createdBy, `schedule:${schedule.schedule_id}`));
    const resumed = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 11 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(resumed.created).toBe(1);
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(2);
  });

  it('allows overlapping firings when the policy says so', async () => {
    const schedule = await tx((t) =>
      createSchedule(t, input({ intervalMinutes: 5, overlapPolicy: 'allow' })),
    );
    await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 5 * MINUTE, defaultBudgetMinor: 100 }),
    );
    const second = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 10 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(second.created).toBe(1);
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(2);
  });

  it('refuses a firing that would cross the daily ceiling', async () => {
    const schedule = await tx((t) =>
      createSchedule(t, input({ intervalMinutes: 5, budgetMinor: 40, dailyBudgetMinor: 100 })),
    );
    const first = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 5 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(first.created).toBe(1);

    // Mark the first task as having spent 70; a second firing of 40 would reach 110.
    await db
      .update(tables.tasks)
      .set({ spentModelMinor: 70, status: 'succeeded' })
      .where(eq(tables.tasks.createdBy, `schedule:${schedule.schedule_id}`));
    const second = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 10 * MINUTE, defaultBudgetMinor: 100 }),
    );

    expect(second.created).toBe(0);
    const runs = await listScheduleRuns(db, tenantId, schedule.schedule_id);
    expect(runs[0]?.outcome).toBe('skipped_daily_budget');
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(1);
  });

  it('refuses to fire into a region that no longer exists, without crashing the tick', async () => {
    const schedule = await tx((t) => createSchedule(t, input()));
    await db.delete(tables.regions).where(eq(tables.regions.id, regionId));

    const report = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 24 * 60 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(report).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    const runs = await listScheduleRuns(db, tenantId, schedule.schedule_id);
    expect(runs[0]?.outcome).toBe('skipped_no_region');
    // The schedule is not stuck: it moved on to the next day.
    expect((await getSchedule(db, tenantId, schedule.schedule_id))?.next_run_at).toBe(
      '2026-12-07T09:00:00.000Z',
    );
  });

  it('stops after the stated number of runs', async () => {
    const schedule = await tx((t) =>
      createSchedule(t, input({ intervalMinutes: 5, remainingRuns: 2 })),
    );
    await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 5 * MINUTE, defaultBudgetMinor: 100 }),
    );
    await db
      .update(tables.tasks)
      .set({ status: 'succeeded' })
      .where(eq(tables.tasks.createdBy, `schedule:${schedule.schedule_id}`));
    await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 10 * MINUTE, defaultBudgetMinor: 100 }),
    );

    const after = await getSchedule(db, tenantId, schedule.schedule_id);
    expect(after).toMatchObject({ status: 'ended', remaining_runs: 0, next_run_at: null });
    expect(await tasksOf(schedule.schedule_id)).toHaveLength(2);

    // A third tick has nothing to do, and resuming is refused rather than silently restarting.
    const third = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 15 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(third.fired).toBe(0);
    await expect(
      tx((t) =>
        resumeSchedule(t, { tenantId, scheduleId: schedule.schedule_id, actorId: 'operator-1' }),
      ),
    ).rejects.toThrow(/no runs left|ended/);
  });

  it('pauses with a reason and resumes without a catch-up burst', async () => {
    const schedule = await tx((t) => createSchedule(t, input({ intervalMinutes: 5 })));

    await expect(
      tx((t) =>
        pauseSchedule(t, {
          tenantId,
          scheduleId: schedule.schedule_id,
          reason: '   ',
          actorId: 'operator-1',
          nowMs: BASE,
        }),
      ),
    ).rejects.toThrow(/requires a reason/);

    const paused = await tx((t) =>
      pauseSchedule(t, {
        tenantId,
        scheduleId: schedule.schedule_id,
        reason: '主机维护中',
        actorId: 'operator-1',
        nowMs: BASE + MINUTE,
      }),
    );
    expect(paused).toMatchObject({
      status: 'paused',
      pause_reason: '主机维护中',
      next_run_at: null,
    });

    // A paused schedule is not due, however long it stays paused.
    const whilePaused = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 500 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(whilePaused.fired).toBe(0);

    const resumedAt = BASE + 500 * MINUTE;
    const resumed = await tx((t) =>
      resumeSchedule(t, {
        tenantId,
        scheduleId: schedule.schedule_id,
        actorId: 'operator-1',
        nowMs: resumedAt,
      }),
    );
    expect(resumed).toMatchObject({ status: 'active', pause_reason: null });
    // One interval from now — not 100 firings for the time spent paused.
    expect(resumed.next_run_at).toBe(new Date(resumedAt + 5 * MINUTE).toISOString());

    const fired = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: resumedAt + 5 * MINUTE, defaultBudgetMinor: 100 }),
    );
    expect(fired.created).toBe(1);
  });

  it('records what happened as events, so a firing is auditable without inference', async () => {
    const schedule = await tx((t) => createSchedule(t, input()));
    await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE + 24 * 60 * MINUTE, defaultBudgetMinor: 100 }),
    );

    const events = await db
      .select()
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.aggregateType, 'schedule'),
          eq(tables.events.aggregateId, schedule.schedule_id),
        ),
      );
    const types = events.map((event) => event.eventType).sort();
    expect(types).toEqual(['schedule.created', 'schedule.fired']);
  });

  it('spreads firings with jitter, and keeps one schedule’s jitter stable', async () => {
    const a = await tx((t) =>
      createSchedule(t, input({ slug: 'jitter-a', intervalMinutes: 5, jitterSeconds: 120 })),
    );
    const b = await tx((t) =>
      createSchedule(t, input({ slug: 'jitter-b', intervalMinutes: 5, jitterSeconds: 120 })),
    );

    // Two schedules with the same period must not land on the same instant: that is the whole
    // point of jitter, and a hash that ignored the schedule id would put them on top of each other.
    expect(a.next_run_at).not.toBe(b.next_run_at);

    // The offset is a function of (schedule, due instant), so re-reading the row cannot move it —
    // a retry that recomputed a fresh random offset would drift the firing after it was recorded.
    const before = a.next_run_at;
    const refired = await tx((t) =>
      fireDueSchedules(t, { tenantId, nowMs: BASE, defaultBudgetMinor: 100 }),
    );
    expect(refired.fired).toBe(0);
    expect((await getSchedule(db, tenantId, a.schedule_id))?.next_run_at).toBe(before);

    // And the spread stays inside the declared window.
    const spread = Math.abs(Date.parse(a.next_run_at!) - Date.parse(b.next_run_at!));
    expect(spread).toBeLessThanOrEqual(120_000);
  });
});
