/**
 * Schedules: the world acting without being asked (WH-SPEC-001 §12.7).
 *
 * The problem this solves is narrow and specific. Before this module the only things that could
 * make an agent act were a user message and a dispatched task, so the whole system was reactive:
 * nothing happened unless the operator typed. A schedule is a stored intention that becomes a
 * *task* at a due time — and a task is a `task_assigned` trigger, which `decidesModelCall`
 * already allows. Nothing here pokes an idle agent, so the cost guarantee in §8.4 survives.
 *
 * The properties that keep a scheduler from becoming a liability:
 *
 *  - **A firing is idempotent.** `schedule_runs` is unique on (schedule, due_at). Two workers
 *    that both see the same due instant cannot both create a task, because the second insert is
 *    refused by the database (§40.2) — not by a check-then-insert in application code.
 *  - **A backlog never becomes a burst.** The default catch-up policy is `none`: a schedule that
 *    was down for an hour fires once at its next due time, not once per missed minute. This is
 *    the "preventing runs when reactivating a sensor" lesson from Dagster's declarative
 *    automation, and it is why `next_run_at` is advanced past every missed instant.
 *  - **Overlap is `skip` by default.** If the previous firing's task is still unfinished, the
 *    new one is not created and the run row says so. Silently piling tasks onto a busy agent is
 *    how a schedule turns into a queue nobody can drain.
 *  - **A budget is stated per firing and per day.** A scheduled loop is exactly the shape of
 *    process that spends without limit; the daily ceiling is what makes "run every 5 minutes"
 *    safe to enable.
 *  - **Every refusal is a fact.** `schedule.skipped` and `schedule_runs.outcome` record why
 *    nothing was created, which is the one thing a task table can never tell you.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import { newId, ProtocolError, SCHEDULE_EVENTS } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

import { createTask } from './create.js';
import {
  assertTimezone,
  nextCronOccurrence,
  parseCron,
  startOfLocalDay,
  type CronFields,
} from './cron.js';

export type ScheduleStatus = 'active' | 'paused' | 'ended';
export type OverlapPolicy = 'skip' | 'queue_one' | 'allow';
export type CatchUpPolicy = 'none' | 'catch_up_once';
export type ScheduleRunOutcome =
  | 'created'
  | 'skipped_overlap'
  | 'skipped_daily_budget'
  | 'skipped_missed'
  | 'skipped_no_region'
  | 'refused'
  | 'failed';

/** Task statuses that mean "this firing has not finished yet". */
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

const SLUG = /^[a-z][a-z0-9-]{2,47}$/;
const MINUTE_MS = 60_000;

export interface ScheduleView {
  readonly schedule_id: string;
  readonly slug: string;
  readonly title: string;
  readonly goal: string;
  readonly completion_criteria: readonly string[];
  readonly allowed_regions: readonly string[];
  readonly allowed_capabilities: readonly string[];
  readonly cron: string | null;
  readonly interval_minutes: number | null;
  readonly timezone: string;
  readonly starts_at: string | null;
  readonly ends_at: string | null;
  readonly budget_minor: number | null;
  readonly daily_budget_minor: number | null;
  readonly overlap_policy: OverlapPolicy;
  readonly catch_up: CatchUpPolicy;
  readonly jitter_seconds: number;
  readonly status: ScheduleStatus;
  readonly pause_reason: string | null;
  readonly paused_at: string | null;
  readonly remaining_runs: number | null;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_task_id: string | null;
  readonly last_outcome: string | null;
  readonly run_count: number;
  readonly created_by: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CreateScheduleInput {
  readonly tenantId: string;
  readonly slug: string;
  readonly title: string;
  readonly goal: string;
  readonly completionCriteria: readonly string[];
  readonly allowedRegions: readonly string[];
  readonly allowedCapabilities: readonly string[];
  /** Exactly one of `cron` / `intervalMinutes`; the database refuses both and neither. */
  readonly cron?: string | null;
  readonly intervalMinutes?: number | null;
  readonly timezone?: string;
  readonly startsAt?: number | null;
  readonly endsAt?: number | null;
  readonly budgetMinor?: number | null;
  readonly dailyBudgetMinor?: number | null;
  readonly overlapPolicy?: OverlapPolicy;
  readonly catchUp?: CatchUpPolicy;
  readonly jitterSeconds?: number;
  readonly remainingRuns?: number | null;
  readonly createdBy: string;
  readonly nowMs?: number;
}

function textList(values: readonly string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
}

function view(row: typeof tables.schedules.$inferSelect): ScheduleView {
  return {
    schedule_id: row.id,
    slug: row.slug,
    title: row.title,
    goal: row.goal,
    completion_criteria: (row.completionCriteria ?? []) as string[],
    allowed_regions: (row.allowedRegions ?? []) as string[],
    allowed_capabilities: (row.allowedCapabilities ?? []) as string[],
    cron: row.cron,
    interval_minutes: row.intervalMinutes,
    timezone: row.timezone,
    starts_at: row.startsAt?.toISOString() ?? null,
    ends_at: row.endsAt?.toISOString() ?? null,
    budget_minor: row.budgetMinor,
    daily_budget_minor: row.dailyBudgetMinor,
    overlap_policy: row.overlapPolicy as OverlapPolicy,
    catch_up: row.catchUp as CatchUpPolicy,
    jitter_seconds: row.jitterSeconds,
    status: row.status as ScheduleStatus,
    pause_reason: row.pauseReason,
    paused_at: row.pausedAt?.toISOString() ?? null,
    remaining_runs: row.remainingRuns,
    next_run_at: row.nextRunAt?.toISOString() ?? null,
    last_run_at: row.lastRunAt?.toISOString() ?? null,
    last_task_id: row.lastTaskId,
    last_outcome: row.lastOutcome,
    run_count: row.runCount,
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * Jitter that is stable per due instant.
 *
 * A hash of (schedule, due time) rather than a random number: a worker that retries the same due
 * instant computes the same offset, so `next_run_at` does not drift and a firing cannot move
 * after it has been recorded.
 */
function jitterFor(scheduleId: string, dueMs: number, jitterSeconds: number): number {
  if (jitterSeconds <= 0) return 0;
  let hash = 2166136261;
  for (const char of `${scheduleId}:${dueMs}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (Math.abs(hash) % (jitterSeconds + 1)) * 1000;
}

/** The next due instant strictly after `afterMs`, or null when the schedule can never fire again. */
export function computeNextRun(
  schedule: {
    readonly id: string;
    readonly cron: string | null;
    readonly intervalMinutes: number | null;
    readonly timezone: string;
    readonly jitterSeconds: number;
    readonly endsAt: Date | null;
  },
  afterMs: number,
  cached?: CronFields,
): number | null {
  let due: number | null;
  if (schedule.cron !== null) {
    const fields = cached ?? parseCron(schedule.cron);
    due = nextCronOccurrence(fields, schedule.timezone, afterMs);
  } else if (schedule.intervalMinutes !== null && schedule.intervalMinutes > 0) {
    // An interval schedule has no wall-clock meaning, so it is anchored to `afterMs` and is
    // immune to DST by construction.
    due = afterMs + schedule.intervalMinutes * MINUTE_MS;
  } else {
    due = null;
  }
  if (due === null) return null;
  const withJitter = due + jitterFor(schedule.id, due, schedule.jitterSeconds);
  if (schedule.endsAt !== null && withJitter > schedule.endsAt.getTime()) return null;
  return withJitter;
}

async function appendScheduleEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly scheduleId: string;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly nowMs: number;
    readonly principalId?: string;
  },
): Promise<void> {
  await new EventStore(tx).append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'scheduler' },
      subject: { kind: 'schedule', id: input.scheduleId },
      ...(input.principalId === undefined ? {} : { principal_id: input.principalId }),
      sensitivity: 'internal',
      event_type: input.eventType,
      data: input.data,
    },
    newId(input.nowMs),
  );
}

/** Validate the parts of a schedule that the database cannot check for meaning. */
function validate(input: CreateScheduleInput): { timezone: string } {
  const problems: string[] = [];
  if (!SLUG.test(input.slug)) problems.push('slug must be lower-kebab-case (3-48 chars)');
  if (input.title.trim().length < 1 || input.title.trim().length > 120) {
    problems.push('title must be 1-120 characters');
  }
  if (input.goal.trim().length < 1) problems.push('goal must not be empty');
  if (textList(input.completionCriteria).length === 0) {
    problems.push('a schedule must state at least one completion criterion');
  }
  if (textList(input.allowedRegions).length === 0) {
    problems.push('a schedule must name at least one allowed region');
  }
  const hasCron = input.cron !== undefined && input.cron !== null && input.cron.trim().length > 0;
  const hasInterval = input.intervalMinutes !== undefined && input.intervalMinutes !== null;
  if (hasCron === hasInterval) {
    problems.push('give exactly one of cron and interval_minutes');
  }
  if (hasCron) {
    try {
      parseCron(input.cron!);
    } catch (err) {
      problems.push(err instanceof ProtocolError ? err.message : 'cron is not valid');
    }
  }
  if (hasInterval) {
    const minutes = input.intervalMinutes!;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10_080) {
      problems.push('interval_minutes must be an integer between 1 and 10080');
    }
  }
  for (const [name, value] of [
    ['budget_minor', input.budgetMinor],
    ['daily_budget_minor', input.dailyBudgetMinor],
  ] as const) {
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 0) {
      problems.push(`${name} must be a non-negative integer of minor units`);
    }
  }
  if (input.remainingRuns !== undefined && input.remainingRuns !== null) {
    if (!Number.isInteger(input.remainingRuns) || input.remainingRuns < 0) {
      problems.push('remaining_runs must be a non-negative integer');
    }
  }
  if (input.jitterSeconds !== undefined) {
    if (
      !Number.isInteger(input.jitterSeconds) ||
      input.jitterSeconds < 0 ||
      input.jitterSeconds > 86_400
    ) {
      problems.push('jitter_seconds must be between 0 and 86400');
    }
  }
  const timezone = input.timezone ?? 'UTC';
  try {
    assertTimezone(timezone);
  } catch (err) {
    problems.push(err instanceof ProtocolError ? err.message : 'timezone is not valid');
  }
  if (problems.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', problems.join('; '));
  }
  return { timezone };
}

export async function createSchedule(tx: Tx, input: CreateScheduleInput): Promise<ScheduleView> {
  const nowMs = input.nowMs ?? Date.now();
  const { timezone } = validate(input);
  const id = newId(nowMs);

  const [existing] = await tx
    .select({ id: tables.schedules.id })
    .from(tables.schedules)
    .where(
      and(eq(tables.schedules.tenantId, input.tenantId), eq(tables.schedules.slug, input.slug)),
    )
    .limit(1);
  if (existing !== undefined) {
    throw new ProtocolError('VERSION_CONFLICT', `a schedule named ${input.slug} already exists`, {
      details: { schedule_id: existing.id },
    });
  }

  const startsAt =
    input.startsAt === undefined || input.startsAt === null ? null : new Date(input.startsAt);
  const endsAt =
    input.endsAt === undefined || input.endsAt === null ? null : new Date(input.endsAt);
  // The first due instant is computed from the later of "now" and the start time, so a schedule
  // created for next week does not fire the moment it is saved.
  const anchor = Math.max(nowMs, startsAt?.getTime() ?? nowMs);
  const nextRunAt = computeNextRun(
    {
      id,
      cron: input.cron ?? null,
      intervalMinutes: input.intervalMinutes ?? null,
      timezone,
      jitterSeconds: input.jitterSeconds ?? 0,
      endsAt,
    },
    anchor,
  );

  const [row] = await tx
    .insert(tables.schedules)
    .values({
      id,
      tenantId: input.tenantId,
      slug: input.slug,
      title: input.title.trim(),
      goal: input.goal.trim(),
      completionCriteria: textList(input.completionCriteria),
      allowedRegions: textList(input.allowedRegions),
      allowedCapabilities: textList(input.allowedCapabilities),
      cron: input.cron ?? null,
      intervalMinutes: input.intervalMinutes ?? null,
      timezone,
      startsAt,
      endsAt,
      budgetMinor: input.budgetMinor ?? null,
      dailyBudgetMinor: input.dailyBudgetMinor ?? null,
      overlapPolicy: input.overlapPolicy ?? 'skip',
      catchUp: input.catchUp ?? 'none',
      jitterSeconds: input.jitterSeconds ?? 0,
      status: 'active',
      remainingRuns: input.remainingRuns ?? null,
      nextRunAt: nextRunAt === null ? null : new Date(nextRunAt),
      createdBy: input.createdBy,
      createdAt: new Date(nowMs),
      updatedAt: new Date(nowMs),
    })
    .returning();
  if (row === undefined) throw new Error('schedule insert returned no row');

  await appendScheduleEvent(tx, {
    tenantId: input.tenantId,
    scheduleId: id,
    eventType: SCHEDULE_EVENTS.created,
    principalId: input.createdBy,
    nowMs,
    data: {
      slug: row.slug,
      title: row.title,
      cron: row.cron,
      interval_minutes: row.intervalMinutes,
      timezone: row.timezone,
      next_run_at: row.nextRunAt?.toISOString() ?? null,
      overlap_policy: row.overlapPolicy,
      catch_up: row.catchUp,
      budget_minor: row.budgetMinor,
      daily_budget_minor: row.dailyBudgetMinor,
    },
  });

  return view(row);
}

/** Pause with a reason: a paused schedule whose reason is lost is indistinguishable from a bug. */
export async function pauseSchedule(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly scheduleId: string;
    readonly reason: string;
    readonly actorId: string;
    readonly nowMs?: number;
  },
): Promise<ScheduleView> {
  const nowMs = input.nowMs ?? Date.now();
  const reason = input.reason.trim();
  if (reason.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'pausing a schedule requires a reason');
  }
  const [row] = await tx
    .update(tables.schedules)
    .set({
      status: 'paused',
      pauseReason: reason,
      pausedAt: new Date(nowMs),
      pausedBy: input.actorId,
      // The due time is dropped, not kept: a paused schedule must not look like it is about to
      // fire, and resuming recomputes it from the present.
      nextRunAt: null,
      updatedAt: new Date(nowMs),
      version: sql`${tables.schedules.version} + 1`,
    })
    .where(
      and(eq(tables.schedules.tenantId, input.tenantId), eq(tables.schedules.id, input.scheduleId)),
    )
    .returning();
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'schedule does not exist');
  }
  await appendScheduleEvent(tx, {
    tenantId: input.tenantId,
    scheduleId: row.id,
    eventType: SCHEDULE_EVENTS.paused,
    principalId: input.actorId,
    nowMs,
    data: { reason },
  });
  return view(row);
}

/**
 * Resume, without a catch-up burst.
 *
 * The next due time is computed from *now*, never from the instant it was paused or the instant
 * it missed. A schedule paused for a week fires once at its next natural time — which is the
 * default `catch_up = 'none'` behaviour expressed at the one place it matters most.
 */
export async function resumeSchedule(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly scheduleId: string;
    readonly actorId: string;
    readonly nowMs?: number;
  },
): Promise<ScheduleView> {
  const nowMs = input.nowMs ?? Date.now();
  const [current] = await tx
    .select()
    .from(tables.schedules)
    .where(
      and(eq(tables.schedules.tenantId, input.tenantId), eq(tables.schedules.id, input.scheduleId)),
    )
    .for('update');
  if (current === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'schedule does not exist');
  }
  if (current.status === 'ended') {
    throw new ProtocolError('VALIDATION_FAILED', 'an ended schedule cannot be resumed');
  }
  if (current.remainingRuns !== null && current.remainingRuns <= 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'this schedule has no runs left');
  }

  const nextRunAt = computeNextRun(
    {
      id: current.id,
      cron: current.cron,
      intervalMinutes: current.intervalMinutes,
      timezone: current.timezone,
      jitterSeconds: current.jitterSeconds,
      endsAt: current.endsAt,
    },
    nowMs,
  );
  const [row] = await tx
    .update(tables.schedules)
    .set({
      status: nextRunAt === null ? 'ended' : 'active',
      pauseReason: null,
      pausedAt: null,
      pausedBy: null,
      nextRunAt: nextRunAt === null ? null : new Date(nextRunAt),
      updatedAt: new Date(nowMs),
      version: sql`${tables.schedules.version} + 1`,
    })
    .where(eq(tables.schedules.id, current.id))
    .returning();
  if (row === undefined) throw new Error('schedule resume returned no row');

  await appendScheduleEvent(tx, {
    tenantId: input.tenantId,
    scheduleId: row.id,
    eventType: SCHEDULE_EVENTS.resumed,
    principalId: input.actorId,
    nowMs,
    data: { next_run_at: row.nextRunAt?.toISOString() ?? null },
  });
  return view(row);
}

export async function listSchedules(
  db: Db | Tx,
  tenantId: string,
  limit = 100,
): Promise<readonly ScheduleView[]> {
  const rows = await db
    .select()
    .from(tables.schedules)
    .where(eq(tables.schedules.tenantId, tenantId))
    .orderBy(desc(tables.schedules.createdAt))
    .limit(Math.min(limit, 200));
  return rows.map(view);
}

export async function getSchedule(
  db: Db | Tx,
  tenantId: string,
  scheduleId: string,
): Promise<ScheduleView | null> {
  const [row] = await db
    .select()
    .from(tables.schedules)
    .where(and(eq(tables.schedules.tenantId, tenantId), eq(tables.schedules.id, scheduleId)))
    .limit(1);
  return row === undefined ? null : view(row);
}

export interface ScheduleRunView {
  readonly run_id: string;
  readonly schedule_id: string;
  readonly due_at: string;
  readonly fired_at: string;
  readonly outcome: ScheduleRunOutcome;
  readonly detail: string | null;
  readonly task_id: string | null;
}

export async function listScheduleRuns(
  db: Db | Tx,
  tenantId: string,
  scheduleId: string,
  limit = 20,
): Promise<readonly ScheduleRunView[]> {
  const rows = await db
    .select()
    .from(tables.scheduleRuns)
    .where(
      and(
        eq(tables.scheduleRuns.tenantId, tenantId),
        eq(tables.scheduleRuns.scheduleId, scheduleId),
      ),
    )
    .orderBy(desc(tables.scheduleRuns.dueAt))
    .limit(Math.min(limit, 100));
  return rows.map((row) => ({
    run_id: row.id,
    schedule_id: row.scheduleId,
    due_at: row.dueAt.toISOString(),
    fired_at: row.firedAt.toISOString(),
    outcome: row.outcome as ScheduleRunOutcome,
    detail: row.detail,
    task_id: row.taskId,
  }));
}

export interface FireDueOptions {
  readonly tenantId: string;
  readonly nowMs?: number;
  /** Ceiling used when the schedule states none. */
  readonly defaultBudgetMinor: number;
  /** How many due schedules to process in one tick. */
  readonly limit?: number;
}

export interface FireReport {
  readonly fired: number;
  readonly created: number;
  readonly skipped: number;
  readonly refused: number;
  readonly failed: number;
  /** Firings that were left due on purpose, waiting for the previous task to finish. */
  readonly deferred: number;
  readonly runs: readonly ScheduleRunView[];
}

/**
 * How late a firing may be and still count as "on time".
 *
 * A worker that was down for an hour must not fire a 5-minute schedule twelve times in a row
 * to make up for it. The grace is the schedule's own period for an interval schedule and a
 * quarter of an hour for a cron one: past that, the firing is *missed*, and what happens next is
 * the `catch_up` policy's decision rather than the worker's.
 */
function graceMsFor(schedule: { readonly intervalMinutes: number | null }): number {
  return schedule.intervalMinutes === null
    ? 15 * MINUTE_MS
    : Math.max(schedule.intervalMinutes * MINUTE_MS, MINUTE_MS);
}

/**
 * Fire every schedule that is due, at most once per due instant.
 *
 * Called from the coordination worker's tick. The row lock plus the unique index on
 * (schedule, due_at) is what makes "at most once" a database fact rather than a hope.
 */
export async function fireDueSchedules(tx: Tx, options: FireDueOptions): Promise<FireReport> {
  const nowMs = options.nowMs ?? Date.now();
  const due = await tx
    .select()
    .from(tables.schedules)
    .where(
      and(
        eq(tables.schedules.tenantId, options.tenantId),
        eq(tables.schedules.status, 'active'),
        sql`${tables.schedules.nextRunAt} is not null and ${tables.schedules.nextRunAt} <= ${new Date(nowMs)}`,
      ),
    )
    .orderBy(tables.schedules.nextRunAt)
    .limit(Math.min(options.limit ?? 20, 100))
    .for('update', { skipLocked: true });

  const runs: ScheduleRunView[] = [];
  let created = 0;
  let skipped = 0;
  let refused = 0;
  let failed = 0;
  let deferred = 0;

  for (const schedule of due) {
    const dueAt = schedule.nextRunAt!;
    const dueMs = dueAt.getTime();
    const fields = schedule.cron === null ? undefined : parseCron(schedule.cron);
    const clock = {
      id: schedule.id,
      cron: schedule.cron,
      intervalMinutes: schedule.intervalMinutes,
      timezone: schedule.timezone,
      jitterSeconds: schedule.jitterSeconds,
      endsAt: schedule.endsAt,
    };

    // Another worker already answered for this instant. Only make sure the schedule is not
    // stuck pointing at a due time that is spent.
    const [already] = await tx
      .select({ id: tables.scheduleRuns.id })
      .from(tables.scheduleRuns)
      .where(
        and(eq(tables.scheduleRuns.scheduleId, schedule.id), eq(tables.scheduleRuns.dueAt, dueAt)),
      )
      .limit(1);
    if (already !== undefined) {
      const following = computeNextRun(clock, dueMs, fields);
      await advance(tx, schedule, following, nowMs, { countRun: false });
      continue;
    }

    // `queue_one` defers instead of refusing: the due instant is left alone, so exactly one
    // firing waits for the previous task rather than being lost or piling up.
    if (schedule.overlapPolicy === 'queue_one' && (await previousFiringUnfinished(tx, schedule))) {
      deferred += 1;
      continue;
    }

    const stale = nowMs - dueMs > graceMsFor(schedule);
    if (stale && schedule.catchUp === 'none') {
      // No catch-up: every missed instant is abandoned at once and the schedule resumes at its
      // next natural time. This is the single most important line for cost — it is what keeps a
      // restarted worker from spending the backlog.
      const following = computeNextRun(clock, nowMs, fields);
      const outcome: ScheduleRunOutcome = 'skipped_missed';
      const detail = `due at ${dueAt.toISOString()} was missed by ${Math.round((nowMs - dueMs) / MINUTE_MS)} minutes; catch_up is none`;
      await advance(tx, schedule, following, nowMs, { countRun: true, outcome });
      await recordRun(tx, {
        tenantId: options.tenantId,
        scheduleId: schedule.id,
        dueAt,
        nowMs,
        outcome,
        detail,
        taskId: null,
      });
      runs.push({
        run_id: newId(nowMs),
        schedule_id: schedule.id,
        due_at: dueAt.toISOString(),
        fired_at: new Date(nowMs).toISOString(),
        outcome,
        detail,
        task_id: null,
      });
      skipped += 1;
      continue;
    }

    // A firing that is late but allowed to catch up jumps straight past the backlog, so
    // `catch_up_once` really is once.
    const following = computeNextRun(clock, stale ? nowMs : dueMs, fields);

    const outcome = await fireOne(tx, {
      schedule,
      dueAt,
      nowMs,
      defaultBudgetMinor: options.defaultBudgetMinor,
    });
    await recordRun(tx, {
      tenantId: options.tenantId,
      scheduleId: schedule.id,
      dueAt,
      nowMs,
      outcome: outcome.outcome,
      detail: outcome.detail,
      taskId: outcome.taskId,
    });
    await advance(tx, schedule, following, nowMs, {
      countRun: true,
      outcome: outcome.outcome,
      // Only a firing that actually produced work uses up a run: a refusal is not a run.
      ...(outcome.taskId === null ? {} : { spent: true }),
      ...(outcome.taskId === null ? {} : { lastTaskId: outcome.taskId }),
    });

    runs.push({
      run_id: outcome.runId,
      schedule_id: schedule.id,
      due_at: dueAt.toISOString(),
      fired_at: new Date(nowMs).toISOString(),
      outcome: outcome.outcome,
      detail: outcome.detail,
      task_id: outcome.taskId,
    });
    if (outcome.outcome === 'created') created += 1;
    else if (outcome.outcome === 'failed') failed += 1;
    else if (outcome.outcome === 'refused') refused += 1;
    else skipped += 1;
  }

  return { fired: runs.length, created, skipped, refused, failed, deferred, runs };
}

async function previousFiringUnfinished(
  tx: Tx,
  schedule: typeof tables.schedules.$inferSelect,
): Promise<boolean> {
  if (schedule.lastTaskId === null) return false;
  const [previous] = await tx
    .select({ status: tables.tasks.status })
    .from(tables.tasks)
    .where(
      and(eq(tables.tasks.tenantId, schedule.tenantId), eq(tables.tasks.id, schedule.lastTaskId)),
    )
    .limit(1);
  return previous !== undefined && (UNFINISHED as readonly string[]).includes(previous.status);
}

/**
 * Move `next_run_at` forward, and end the schedule when it can never fire again.
 *
 * Every path through a firing ends here, so a schedule can never be left pointing at a due time
 * that has already been answered — which is how a scheduler silently re-fires forever.
 */
async function advance(
  tx: Tx,
  schedule: typeof tables.schedules.$inferSelect,
  following: number | null,
  nowMs: number,
  options: {
    readonly countRun: boolean;
    readonly outcome?: ScheduleRunOutcome;
    readonly spent?: boolean;
    readonly lastTaskId?: string;
  },
): Promise<void> {
  const remaining =
    options.spent === true && schedule.remainingRuns !== null
      ? Math.max(0, schedule.remainingRuns - 1)
      : schedule.remainingRuns;
  const exhausted = remaining !== null && remaining === 0;
  const ended = exhausted || following === null;
  await tx
    .update(tables.schedules)
    .set({
      nextRunAt: ended ? null : new Date(following!),
      lastRunAt: new Date(nowMs),
      remainingRuns: remaining,
      status: ended ? 'ended' : schedule.status,
      ...(options.countRun ? { runCount: sql`${tables.schedules.runCount} + 1` } : {}),
      ...(options.outcome === undefined ? {} : { lastOutcome: options.outcome }),
      ...(options.lastTaskId === undefined ? {} : { lastTaskId: options.lastTaskId }),
      updatedAt: new Date(nowMs),
      version: sql`${tables.schedules.version} + 1`,
    })
    .where(eq(tables.schedules.id, schedule.id));
  if (ended) {
    await appendScheduleEvent(tx, {
      tenantId: schedule.tenantId,
      scheduleId: schedule.id,
      eventType: SCHEDULE_EVENTS.ended,
      nowMs,
      data: { reason: exhausted ? 'remaining_runs exhausted' : 'no further due time' },
    });
  }
}

interface FireOutcome {
  readonly runId: string;
  readonly outcome: ScheduleRunOutcome;
  readonly detail: string | null;
  readonly taskId: string | null;
}

async function fireOne(
  tx: Tx,
  input: {
    readonly schedule: typeof tables.schedules.$inferSelect;
    readonly dueAt: Date;
    readonly nowMs: number;
    readonly defaultBudgetMinor: number;
  },
): Promise<FireOutcome> {
  const { schedule, nowMs } = input;
  const runId = newId(nowMs);
  const allowedRegions = (schedule.allowedRegions ?? []) as string[];
  const allowedCapabilities = (schedule.allowedCapabilities ?? []) as string[];

  const refuse = (
    outcome: ScheduleRunOutcome,
    detail: string,
    taskId: string | null = null,
  ): FireOutcome => ({ runId, outcome, detail, taskId });

  // A schedule whose previous firing has not finished: the default is to skip, and to say so.
  if (schedule.overlapPolicy === 'skip' && (await previousFiringUnfinished(tx, schedule))) {
    return refuse(
      'skipped_overlap',
      `the previous firing's task ${schedule.lastTaskId} has not finished`,
    );
  }

  // A region that was retired after the schedule was written is an operational fact, not a
  // crash: the task would be refused at submission anyway, and saying why is more useful.
  const knownRegions = await tx
    .select({ id: tables.regions.id })
    .from(tables.regions)
    .where(eq(tables.regions.tenantId, schedule.tenantId));
  const known = new Set(knownRegions.map((row) => row.id));
  const missingRegions = allowedRegions.filter((regionId) => !known.has(regionId));
  if (missingRegions.length > 0) {
    return refuse('skipped_no_region', `regions no longer exist: ${missingRegions.join(', ')}`);
  }

  // The daily ceiling is read from the tasks this schedule actually created, in the schedule's
  // own timezone — so "per day" means the operator's day, not the server's.
  if (schedule.dailyBudgetMinor !== null) {
    const dayStart = startOfLocalDay(nowMs, schedule.timezone);
    const [spent] = await tx
      .select({ total: sql<string>`coalesce(sum(${tables.tasks.spentModelMinor}), 0)` })
      .from(tables.tasks)
      .where(
        and(
          eq(tables.tasks.tenantId, schedule.tenantId),
          eq(tables.tasks.createdBy, `schedule:${schedule.id}`),
          sql`${tables.tasks.createdAt} >= ${new Date(dayStart)}`,
        ),
      );
    const total = Number(spent?.total ?? 0);
    const ceiling = schedule.budgetMinor ?? input.defaultBudgetMinor;
    if (total + ceiling > schedule.dailyBudgetMinor) {
      return refuse(
        'skipped_daily_budget',
        `today's scheduled spend ${total} plus ${ceiling} would exceed the daily ceiling ${schedule.dailyBudgetMinor}`,
      );
    }
  }

  try {
    const created = await createTask(tx, {
      tenantId: schedule.tenantId,
      title: schedule.title,
      goal: schedule.goal,
      createdBy: `schedule:${schedule.id}`,
      allowedRegions,
      allowedCapabilities,
      completionCriteria: (schedule.completionCriteria ?? []) as string[],
      budget: { max_model_cost: schedule.budgetMinor ?? input.defaultBudgetMinor },
      // One firing, one task: the key is the schedule and the due instant, so a retried tick
      // deduplicates instead of creating a second task for the same firing.
      idempotency: {
        key: `schedule:${schedule.id}:${input.dueAt.toISOString()}`,
        windowSeconds: 86_400,
      },
      queue: true,
      nowMs,
    });
    await appendScheduleEvent(tx, {
      tenantId: schedule.tenantId,
      scheduleId: schedule.id,
      eventType: SCHEDULE_EVENTS.fired,
      nowMs,
      data: {
        task_id: created.taskId,
        due_at: input.dueAt.toISOString(),
        deduplicated: created.deduplicated,
      },
    });
    return { runId, outcome: 'created', detail: null, taskId: created.taskId };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const outcome: ScheduleRunOutcome =
      err instanceof ProtocolError && err.code === 'VALIDATION_FAILED' ? 'refused' : 'failed';
    await appendScheduleEvent(tx, {
      tenantId: schedule.tenantId,
      scheduleId: schedule.id,
      eventType: SCHEDULE_EVENTS.skipped,
      nowMs,
      data: { outcome, detail, due_at: input.dueAt.toISOString() },
    });
    return { runId, outcome, detail, taskId: null };
  }
}

async function recordRun(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly scheduleId: string;
    readonly dueAt: Date;
    readonly nowMs: number;
    readonly outcome: ScheduleRunOutcome;
    readonly detail: string | null;
    readonly taskId: string | null;
  },
): Promise<void> {
  // `onConflictDoNothing` because the unique index is the arbiter: if another worker won the
  // race for this due instant, this run simply does not exist — and neither does a second task.
  await tx
    .insert(tables.scheduleRuns)
    .values({
      id: newId(input.nowMs),
      tenantId: input.tenantId,
      scheduleId: input.scheduleId,
      dueAt: input.dueAt,
      firedAt: new Date(input.nowMs),
      outcome: input.outcome,
      detail: input.detail,
      taskId: input.taskId,
    })
    .onConflictDoNothing({ target: [tables.scheduleRuns.scheduleId, tables.scheduleRuns.dueAt] });
}

/** Which schedules are due right now — for the console and for the worker's own log. */
export async function listDueSchedules(
  db: Db | Tx,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<readonly ScheduleView[]> {
  const rows = await db
    .select()
    .from(tables.schedules)
    .where(
      and(
        eq(tables.schedules.tenantId, tenantId),
        eq(tables.schedules.status, 'active'),
        sql`${tables.schedules.nextRunAt} is not null and ${tables.schedules.nextRunAt} <= ${new Date(nowMs)}`,
      ),
    )
    .orderBy(tables.schedules.nextRunAt);
  return rows.map(view);
}

/** Tasks a schedule created and has not finished — the "what is this schedule waiting on" view. */
export async function unfinishedTasksOf(
  db: Db | Tx,
  tenantId: string,
  scheduleId: string,
): Promise<readonly { task_id: string; status: string; title: string }[]> {
  const rows = await db
    .select({
      id: tables.tasks.id,
      status: tables.tasks.status,
      title: tables.tasks.title,
    })
    .from(tables.tasks)
    .where(
      and(
        eq(tables.tasks.tenantId, tenantId),
        eq(tables.tasks.createdBy, `schedule:${scheduleId}`),
        inArray(tables.tasks.status, [...UNFINISHED]),
      ),
    );
  return rows.map((row) => ({ task_id: row.id, status: row.status, title: row.title }));
}
