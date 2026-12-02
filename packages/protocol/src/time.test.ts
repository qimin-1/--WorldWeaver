import { describe, expect, it } from 'vitest';

import {
  FixedClock,
  assessClock,
  assessFreshness,
  expiresAt,
  formatInstant,
  parseInstant,
} from './time.js';

const T0 = '2026-12-02T02:00:00.000Z';

describe('instant parsing and formatting', () => {
  it('round-trips RFC 3339 into UTC form', () => {
    const d = parseInstant('2026-12-02T10:00:00+08:00');
    expect(formatInstant(d)).toBe(T0);
  });

  it('throws instead of producing Invalid Date', () => {
    expect(() => parseInstant('2026-13-99')).toThrow(TypeError);
    expect(() => formatInstant(new Date('nope'))).toThrow(TypeError);
  });
});

describe('FixedClock', () => {
  it('starts at the given instant and advances deterministically', () => {
    const clock = new FixedClock(T0);
    expect(formatInstant(clock.now())).toBe(T0);
    clock.advance(1500);
    expect(formatInstant(clock.now())).toBe('2026-12-02T02:00:01.500Z');
  });

  it('returns copies, so callers cannot mutate internal time', () => {
    const clock = new FixedClock(T0);
    const first = clock.now();
    first.setTime(0);
    expect(formatInstant(clock.now())).toBe(T0);
  });

  it('supports setting an absolute instant', () => {
    const clock = new FixedClock(T0);
    clock.set('2027-01-01T00:00:00.000Z');
    expect(formatInstant(clock.now())).toBe('2027-01-01T00:00:00.000Z');
  });

  it('rejects non-finite advancement', () => {
    const clock = new FixedClock(T0);
    expect(() => clock.advance(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
  });
});

describe('assessClock (§6.2 / D-01)', () => {
  const received = parseInstant(T0);

  it('accepts a small positive skew', () => {
    const verdict = assessClock(parseInstant('2026-12-02T02:00:02.000Z'), received);
    expect(verdict.suspect).toBe(false);
    expect(verdict.skewMs).toBe(2_000);
  });

  it('flags occurred_at two hours in the future (test vector D-01)', () => {
    const verdict = assessClock(parseInstant('2026-12-02T04:00:00.000Z'), received);
    expect(verdict.suspect).toBe(true);
    expect(verdict.reasons).toContain('occurred_in_future');
    expect(verdict.reasons).toContain('skew_exceeds_tolerance');
  });

  it('flags a clock that ran backwards', () => {
    const verdict = assessClock(parseInstant('2026-12-02T01:00:00.000Z'), received);
    expect(verdict.suspect).toBe(true);
    expect(verdict.reasons).toContain('clock_went_backwards');
  });

  it('respects a custom tolerance', () => {
    const occurred = parseInstant('2026-12-02T02:00:30.000Z');
    expect(assessClock(occurred, received, 60_000).suspect).toBe(false);
    expect(assessClock(occurred, received, 1_000).suspect).toBe(true);
  });

  it('never rewrites the original instant', () => {
    const occurred = parseInstant('2026-12-02T04:00:00.000Z');
    assessClock(occurred, received);
    expect(formatInstant(occurred)).toBe('2026-12-02T04:00:00.000Z');
  });
});

describe('assessFreshness (§6.3 / D-02)', () => {
  const base = {
    source_online: true,
    last_observed_at: T0,
    freshness_ttl_seconds: 300,
  };

  it('is fresh inside the TTL', () => {
    const verdict = assessFreshness(base, parseInstant('2026-12-02T02:04:00.000Z'));
    expect(verdict.stale).toBe(false);
    expect(verdict.ageSeconds).toBe(240);
  });

  it('is stale once the TTL elapses', () => {
    const verdict = assessFreshness(base, parseInstant('2026-12-02T02:05:00.001Z'));
    expect(verdict.stale).toBe(true);
    expect(verdict.ageSeconds).toBe(300);
  });

  it('is stale when the source is offline even if recent', () => {
    const verdict = assessFreshness({ ...base, source_online: false }, parseInstant(T0));
    expect(verdict.stale).toBe(true);
  });
});

describe('expiresAt', () => {
  it('adds the TTL', () => {
    expect(formatInstant(expiresAt(parseInstant(T0), 900_000))).toBe('2026-12-02T02:15:00.000Z');
  });

  it('rejects non-positive or non-finite TTLs', () => {
    const from = parseInstant(T0);
    expect(() => expiresAt(from, 0)).toThrow(RangeError);
    expect(() => expiresAt(from, -5)).toThrow(RangeError);
    expect(() => expiresAt(from, Number.NaN)).toThrow(RangeError);
  });
});
