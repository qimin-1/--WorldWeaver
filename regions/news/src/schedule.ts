/**
 * News scheduling (§22.4, §49.13).
 *
 * Three pure decisions, all made in the *user's* timezone:
 *
 *  - is this source due? (cadence, measured from the last successful fetch)
 *  - is this a quiet hour? (delivery suppressed, fetching may still continue)
 *  - which local date does a digest belong to? (so a catch-up run does not create two digests)
 *
 * They are pure so the tests can pin a clock and a timezone instead of waiting an hour. The
 * timezone maths uses `Intl`, not the server's local time — a server in UTC delivering for a user
 * in +08:00 must not shift every digest by eight hours.
 */

export interface QuietHours {
  readonly startHour: number;
  readonly endHour: number;
}

/** In the user's timezone: hours are [start, end), with a window that may wrap midnight. */
export function hourInTimezone(nowMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    hour12: false,
  });
  const hour = Number(formatter.format(new Date(nowMs)));
  // `hour12: false` can render midnight as 24 in some engines; normalise.
  return hour === 24 ? 0 : hour;
}

export function localDate(nowMs: number, timezone: string): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  // en-CA yields YYYY-MM-DD.
  return formatter.format(new Date(nowMs));
}

export function isQuietHour(quiet: QuietHours | null, hour: number): boolean {
  if (quiet === null) return false;
  if (quiet.startHour === quiet.endHour) return false;
  if (quiet.startHour < quiet.endHour) {
    return hour >= quiet.startHour && hour < quiet.endHour;
  }
  // Wraps midnight, e.g. 22 → 7.
  return hour >= quiet.startHour || hour < quiet.endHour;
}

/** A source is due when its cadence has elapsed. A never-fetched source is always due. */
export function isDue(
  lastFetchedAtMs: number | null,
  cadenceMinutes: number,
  nowMs: number,
): boolean {
  if (lastFetchedAtMs === null) return true;
  return nowMs - lastFetchedAtMs >= cadenceMinutes * 60_000;
}

/**
 * Where a failed fetch resumes from.
 *
 * The cursor is only advanced on success; a failed fetch keeps the previous cursor so the next
 * attempt backfills rather than skipping the window that failed (§22.4 "失败补拉").
 */
export function nextCursorAfterFetch(input: {
  previousCursor: string | null;
  fetchedCursor: string | null;
  succeeded: boolean;
}): string | null {
  if (!input.succeeded) return input.previousCursor;
  return input.fetchedCursor ?? input.previousCursor;
}

/** Backoff for a rate-limited source; bounded so a broken source cannot spin. */
export function backoffAfterRateLimit(retryAfterMs: number, attempt: number): number {
  const base = Math.max(1_000, retryAfterMs);
  return Math.min(base * 2 ** Math.max(0, attempt - 1), 60 * 60_000);
}
