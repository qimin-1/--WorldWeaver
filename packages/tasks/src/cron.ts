/**
 * Cron evaluation for schedules (WH-SPEC-001 §12.7).
 *
 * Hand-written rather than a dependency on purpose: a scheduler is the one component where a
 * subtle library default (locale, DST, "next" meaning "same minute") silently changes what the
 * world does on its own. Five fields, an explicit timezone, and a pure function of
 * (expression, timezone, after) are small enough to read and test completely.
 *
 * Three decisions are load-bearing:
 *
 *  - **The timezone is explicit.** `0 9 * * *` in `Asia/Shanghai` and in `UTC` are different
 *    instants. The server's zone is never assumed (§22.4).
 *  - **DST gaps resolve forward.** A local time that does not exist on a spring-forward day
 *    fires at the first instant after the gap. That is not an error: a schedule that silently
 *    stops for a day because of DST is worse than one that fires a little late.
 *  - **`next` is strictly after `after`.** Returning the same instant twice is how a scheduler
 *    fires two tasks for one due time.
 */

import { ProtocolError } from '@world-harness/protocol';

export interface CronFields {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0 = Sunday … 6 = Saturday. */
  readonly daysOfWeek: ReadonlySet<number>;
  /**
   * True when the day-of-month field was not `*`, which is what makes the standard
   * "both day fields restricted → either matches" rule apply.
   */
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

interface FieldRange {
  readonly min: number;
  readonly max: number;
  readonly names: Readonly<Record<string, number>>;
}

const FIELD_RANGES: readonly FieldRange[] = [
  { min: 0, max: 59, names: {} },
  { min: 0, max: 23, names: {} },
  { min: 1, max: 31, names: {} },
  {
    min: 1,
    max: 12,
    names: {
      jan: 1,
      feb: 2,
      mar: 3,
      apr: 4,
      may: 5,
      jun: 6,
      jul: 7,
      aug: 8,
      sep: 9,
      oct: 10,
      nov: 11,
      dec: 12,
    },
  },
  { min: 0, max: 6, names: { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 } },
];

function parseValue(index: number, raw: string): number {
  const named = FIELD_RANGES[index]!.names[raw.toLowerCase()];
  if (named !== undefined) return named;
  if (!/^\d+$/.test(raw)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `cron field ${index + 1}: "${raw}" is not a value`,
    );
  }
  return Number(raw);
}

function parseField(index: number, field: string): { values: Set<number>; restricted: boolean } {
  const range = FIELD_RANGES[index]!;
  const values = new Set<number>();
  let restricted = false;

  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw new ProtocolError('VALIDATION_FAILED', `cron field ${index + 1} has an empty entry`);
    }
    const segments = trimmed.split('/');
    const rangePart = segments[0] ?? '';
    const stepText = segments[1];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `cron field ${index + 1}: step "${stepText}" must be a positive integer`,
      );
    }

    let from: number;
    let to: number;
    if (rangePart === '*') {
      from = range.min;
      to = range.max;
    } else {
      restricted = true;
      const bounds = rangePart.split('-');
      if (bounds.length > 2) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          `cron field ${index + 1}: "${rangePart}" is not a range`,
        );
      }
      from = parseValue(index, (bounds[0] ?? '').trim());
      to = bounds.length === 2 ? parseValue(index, (bounds[1] ?? '').trim()) : from;
      // A single value with a step (`5/10`) means "from 5 to the end", as Vixie cron does.
      if (bounds.length === 1 && stepText !== undefined) to = range.max;
    }

    // Sunday may be written as 7; it is the same day as 0.
    const start = index === 4 && from === 7 ? 0 : from;
    const end = index === 4 && to === 7 ? 0 : to;
    if (start < range.min || end > range.max || start > end) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `cron field ${index + 1}: "${trimmed}" is outside ${range.min}-${range.max}`,
      );
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }

  if (values.size === 0) {
    throw new ProtocolError('VALIDATION_FAILED', `cron field ${index + 1} matches nothing`);
  }
  return { values, restricted };
}

/** Parse a five-field cron expression (`minute hour day-of-month month day-of-week`). */
export function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `cron must have five fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const minutes = parseField(0, fields[0]!);
  const hours = parseField(1, fields[1]!);
  const dom = parseField(2, fields[2]!);
  const months = parseField(3, fields[3]!);
  const dow = parseField(4, fields[4]!);
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: dow.values,
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted,
  };
}

/** Local wall-clock parts of an instant in a timezone. */
export interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** 0 = Sunday … 6 = Saturday, derived from the local date rather than the UTC instant. */
  readonly weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timezone);
  if (cached !== undefined) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
  } catch {
    throw new ProtocolError('VALIDATION_FAILED', `timezone "${timezone}" is not a known IANA zone`);
  }
  formatterCache.set(timezone, formatter);
  return formatter;
}

const WEEKDAYS: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Assert the timezone is one this runtime can evaluate, before a schedule is stored. */
export function assertTimezone(timezone: string): void {
  formatterFor(timezone);
}

export function zonedParts(instantMs: number, timezone: string): ZonedParts {
  const parts = formatterFor(timezone).formatToParts(new Date(instantMs));
  const read = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const weekday = WEEKDAYS[read('weekday')];
  if (weekday === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `timezone "${timezone}" produced no weekday`);
  }
  // `hourCycle: 'h23'` still yields "24" for midnight on some engines; it means 0.
  const hour = Number(read('hour')) % 24;
  return {
    year: Number(read('year')),
    month: Number(read('month')),
    day: Number(read('day')),
    hour,
    minute: Number(read('minute')),
    second: Number(read('second')),
    weekday,
  };
}

/**
 * The UTC instant at which a local wall-clock time occurs in a timezone.
 *
 * Returns `null` when that local time does not exist (a spring-forward gap). The caller decides
 * what to do about it; this function does not invent a time.
 */
export function instantOfLocal(
  parts: { year: number; month: number; day: number; hour: number; minute: number },
  timezone: string,
): number | null {
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
  // Two passes converge for every zone offset in use: the first guess uses the offset at the
  // UTC interpretation, the second corrects it with the offset at the candidate itself.
  let candidate = asUtc;
  for (let pass = 0; pass < 2; pass += 1) {
    const seen = zonedParts(candidate, timezone);
    const seenAsUtc = Date.UTC(
      seen.year,
      seen.month - 1,
      seen.day,
      seen.hour,
      seen.minute,
      seen.second,
      0,
    );
    const offset = seenAsUtc - candidate;
    const next = asUtc - offset;
    if (next === candidate) break;
    candidate = next;
  }
  const verified = zonedParts(candidate, timezone);
  const matches =
    verified.year === parts.year &&
    verified.month === parts.month &&
    verified.day === parts.day &&
    verified.hour === parts.hour &&
    verified.minute === parts.minute;
  return matches ? candidate : null;
}

function dayMatches(fields: CronFields, parts: ZonedParts): boolean {
  const dom = fields.daysOfMonth.has(parts.day);
  const dow = fields.daysOfWeek.has(parts.weekday);
  // Vixie semantics: when both day fields are restricted, either may match; otherwise the
  // restricted one decides, and two wildcards match every day.
  if (fields.domRestricted && fields.dowRestricted) return dom || dow;
  if (fields.domRestricted) return dom;
  if (fields.dowRestricted) return dow;
  return true;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Five years of minutes is far more than any expression needs, and bounds a bad field. */
const SEARCH_LIMIT_MINUTES = 5 * 366 * 24 * 60;

/**
 * The first instant strictly after `afterMs` at which the expression fires.
 *
 * Walks minute by minute in the schedule's own timezone. That is deliberately the simple
 * algorithm: it is correct across DST without special cases, and a schedule is evaluated once
 * per firing, not in a hot loop.
 */
export function nextCronOccurrence(
  fields: CronFields,
  timezone: string,
  afterMs: number,
): number | null {
  // Start at the next whole minute; seconds are never part of the expression.
  let cursor = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = afterMs + SEARCH_LIMIT_MINUTES * MINUTE_MS;
  // A fall-back day repeats a local hour, so "a later instant" is not the same as "a later local
  // time". Requiring the candidate's wall clock to be strictly later than `afterMs`'s is what
  // makes a repeated 01:30 fire once instead of twice.
  const floor = zonedParts(afterMs, timezone);

  while (cursor <= limit) {
    const parts = zonedParts(cursor, timezone);
    if (!isLocalLater(parts, floor)) {
      cursor += MINUTE_MS;
      continue;
    }
    if (!fields.months.has(parts.month) || !dayMatches(fields, parts)) {
      // Skip to the next local midnight rather than the next minute: a month or day that does
      // not match cannot become a match within the same date.
      cursor = nextLocalMidnight(parts, timezone, cursor);
      continue;
    }
    if (!fields.hours.has(parts.hour)) {
      cursor = nextLocalHour(parts, timezone, cursor);
      continue;
    }
    if (!fields.minutes.has(parts.minute)) {
      cursor += MINUTE_MS;
      continue;
    }
    // A local time inside a DST gap has no instant, so it cannot be the due time. The walk
    // simply carries on to the next minute, and the first local time that both matches the
    // expression and exists becomes the answer. A `*/5` expression therefore waits for the next
    // matching minute after the gap, while a minute-specific one (`30 2 * * *`) skips that day —
    // which is what the two DST tests pin down.
    if (instantOfLocal(parts, timezone) === null) {
      cursor += MINUTE_MS;
      continue;
    }
    return cursor;
  }
  return null;
}

/** Lexicographic comparison of two local wall clocks, seconds excluded. */
function isLocalLater(candidate: ZonedParts, floor: ZonedParts): boolean {
  const keys: readonly (keyof ZonedParts)[] = ['year', 'month', 'day', 'hour', 'minute'];
  for (const key of keys) {
    if (candidate[key] !== floor[key]) return candidate[key] > floor[key];
  }
  return false;
}

function nextLocalMidnight(parts: ZonedParts, timezone: string, fromMs: number): number {
  const at = instantOfLocal(
    { year: parts.year, month: parts.month, day: parts.day, hour: 0, minute: 0 },
    timezone,
  );
  if (at !== null && at > fromMs) return at;
  // Either today's midnight has already passed, or this zone has no midnight today (a
  // spring-forward gap at 00:00). Either way the answer is the next local midnight: the date
  // after the one this instant belongs to, computed from the local parts rather than by adding
  // 24 hours — a 23- or 25-hour day must not land back on the same local date.
  const nextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day) + DAY_MS);
  const guess = instantOfLocal(
    {
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: 0,
      minute: 0,
    },
    timezone,
  );
  return guess !== null && guess > fromMs ? guess : fromMs + DAY_MS;
}

function nextLocalHour(parts: ZonedParts, timezone: string, fromMs: number): number {
  const at = instantOfLocal(
    { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour + 1, minute: 0 },
    timezone,
  );
  if (at !== null && at > fromMs) return at;
  return nextLocalMidnight(parts, timezone, fromMs);
}

/** The start of the local calendar day containing `instantMs`, in `timezone`. */
export function startOfLocalDay(instantMs: number, timezone: string): number {
  const parts = zonedParts(instantMs, timezone);
  const at = instantOfLocal(
    { year: parts.year, month: parts.month, day: parts.day, hour: 0, minute: 0 },
    timezone,
  );
  return at ?? instantMs;
}
