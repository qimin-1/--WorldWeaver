/**
 * Time semantics (WH-SPEC-001 §6.2).
 *
 * The spec distinguishes five timestamps that must never be collapsed:
 *   occurred_at  — when the fact really happened at the source
 *   observed_at  — when a node/connector observed it
 *   received_at  — when the centre received it
 *   recorded_at  — when the centre finished persisting it
 *   expires_at   — when a state/lease/grant/memory stops being valid
 *
 * Storage is UTC, output is RFC 3339 with an explicit offset. Device clocks may be
 * wrong, so the centre must be able to flag `clock_suspect` rather than silently
 * "fixing" the original value. This module provides the primitives; policy lives in
 * the callers.
 */

/** Milliseconds of clock skew tolerated before an observation is flagged suspect. */
export const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

export type Instant = Date;

/** Parse an RFC 3339 timestamp; throws instead of silently producing Invalid Date. */
export function parseInstant(value: string, label = 'instant'): Instant {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new TypeError(`${label}: not a valid RFC 3339 timestamp: ${JSON.stringify(value)}`);
  }
  return d;
}

/** RFC 3339 in UTC with millisecond precision, e.g. `2026-12-02T02:00:00.000Z`. */
export function formatInstant(value: Instant): string {
  if (Number.isNaN(value.getTime())) throw new TypeError('formatInstant: invalid Date');
  return value.toISOString();
}

/** Current time. Single injection point so tests never depend on the wall clock (§31.2). */
export function now(): Instant {
  return new Date();
}

export interface Clock {
  now(): Instant;
}

export const systemClock: Clock = { now };

/** Deterministic clock for tests and replays. */
export class FixedClock implements Clock {
  private current: Instant;

  constructor(start: Instant | string = '2026-01-01T00:00:00.000Z') {
    this.current = typeof start === 'string' ? parseInstant(start) : new Date(start.getTime());
  }

  now(): Instant {
    return new Date(this.current.getTime());
  }

  /** Advance the clock; returns the new instant. */
  advance(ms: number): Instant {
    if (!Number.isFinite(ms)) throw new RangeError('FixedClock.advance: ms must be finite');
    this.current = new Date(this.current.getTime() + ms);
    return this.now();
  }

  set(value: Instant | string): Instant {
    this.current = typeof value === 'string' ? parseInstant(value) : new Date(value.getTime());
    return this.now();
  }
}

export type ClockSuspectReason =
  'occurred_in_future' | 'clock_went_backwards' | 'skew_exceeds_tolerance';

export interface ClockAssessment {
  readonly suspect: boolean;
  readonly skewMs: number;
  readonly reasons: readonly ClockSuspectReason[];
}

/**
 * Judge whether a source timestamp can be trusted (§6.2 / test vector D-01).
 *
 * `occurred_at` far ahead of `received_at` is the classic broken-device-clock shape.
 * The original value is never rewritten — callers persist both values plus this verdict.
 */
export function assessClock(
  occurredAt: Instant,
  receivedAt: Instant,
  toleranceMs: number = DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
): ClockAssessment {
  const skewMs = occurredAt.getTime() - receivedAt.getTime();
  const reasons: ClockSuspectReason[] = [];

  if (skewMs > toleranceMs) {
    reasons.push('occurred_in_future');
    if (skewMs > toleranceMs * 2) reasons.push('skew_exceeds_tolerance');
  } else if (skewMs < -toleranceMs) {
    reasons.push('clock_went_backwards');
    if (skewMs < -toleranceMs * 2) reasons.push('skew_exceeds_tolerance');
  }

  return { suspect: reasons.length > 0, skewMs, reasons };
}

/**
 * Freshness (§6.3): a live state carries a TTL plus the time it was last observed.
 * Callers must render `stale` states as "last known value, possibly outdated", never as
 * live truth. Never delete the last state just because the node went offline.
 */
export interface Freshness {
  readonly source_online: boolean;
  readonly last_observed_at: string;
  readonly freshness_ttl_seconds: number;
}

export interface FreshnessVerdict {
  readonly stale: boolean;
  readonly ageSeconds: number;
  readonly ageMs: number;
}

export function assessFreshness(freshness: Freshness, at: Instant = now()): FreshnessVerdict {
  const observed = parseInstant(freshness.last_observed_at, 'freshness.last_observed_at');
  const ageMs = at.getTime() - observed.getTime();
  const ttlMs = freshness.freshness_ttl_seconds * 1000;
  return {
    stale: !freshness.source_online || ageMs > ttlMs,
    ageSeconds: Math.floor(ageMs / 1000),
    ageMs,
  };
}

/** RFC 3339 for a moment `ms` in the future from `from` (lease/session expiry). */
export function expiresAt(from: Instant, ttlMs: number): Instant {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`expiresAt: ttlMs must be a positive finite number, got ${String(ttlMs)}`);
  }
  return new Date(from.getTime() + ttlMs);
}
