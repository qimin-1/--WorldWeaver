import { beforeEach, describe, expect, it, vi } from 'vitest';

import { assertSlug, idTimestamp, isId, isSlug, newId, resetIdMonotonicState } from './id.js';

// `newId` keeps a process-wide monotonic high-water mark so ids stay ordered even
// inside one millisecond. Each case injects its own timestamps, so the mark must be
// cleared between cases — otherwise a later case with an earlier timestamp looks like
// a backwards clock (which is the behaviour the guard is meant to catch).
beforeEach(() => {
  resetIdMonotonicState();
});

describe('newId (UUIDv7)', () => {
  it('produces a well-formed UUIDv7', () => {
    const id = newId();
    expect(isId(id)).toBe(true);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('embeds the creation timestamp', () => {
    const ms = 1_800_000_000_123;
    const id = newId(ms);
    expect(idTimestamp(id)).toBe(ms);
  });

  it('is strictly increasing within the same millisecond', () => {
    const ms = 1_800_000_000_000;
    const ids = Array.from({ length: 200 }, () => newId(ms));
    const sorted = [...ids].sort();
    expect(sorted).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('orders lexicographically by time', () => {
    const early = newId(1_700_000_000_000);
    const late = newId(1_800_000_000_000);
    expect(early < late).toBe(true);
  });

  it('refuses a backwards clock on the DEFAULT clock, but not on an injected one', () => {
    // Production path: two default-clock calls whose wall clock went backwards must throw. That
    // needs a mocked clock — an injected timestamp deliberately does NOT touch this guard.
    const spy = vi.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000);
    try {
      resetIdMonotonicState();
      newId(); // establishes the high-water mark at 2_000_000_000_000
      spy.mockReturnValue(1_000_000_000_000);
      expect(() => newId()).toThrow(/backwards/);
    } finally {
      spy.mockRestore();
    }

    // Injected clock: the caller states the time deliberately (tests, replays), so an earlier
    // instant is legitimate and must neither throw nor affect the default mark.
    resetIdMonotonicState();
    expect(() => newId(1_000_000_000_000)).not.toThrow();
    // A default-clock call afterwards uses the real wall clock and is unaffected by the
    // injected timestamp having been in the past.
    expect(() => newId()).not.toThrow();
  });

  it('rejects invalid timestamps', () => {
    expect(() => newId(-1)).toThrow(RangeError);
    expect(() => newId(Number.NaN)).toThrow(RangeError);
    expect(() => newId(1.5)).toThrow(RangeError);
  });

  it('rejects malformed ids in isId', () => {
    expect(isId('not-a-uuid')).toBe(false);
    expect(isId('018f0a00-0000-4000-8000-000000000000')).toBe(false); // v4
    expect(isId(undefined)).toBe(false);
    expect(isId(123)).toBe(false);
  });

  it('idTimestamp throws on malformed input', () => {
    expect(() => idTimestamp('nope')).toThrow(TypeError);
  });
});

describe('slug', () => {
  it('accepts the spec example', () => {
    expect(isSlug('region.server.prod-01')).toBe(true);
    expect(assertSlug('coding-primary')).toBe('coding-primary');
  });

  it('rejects unsafe shapes', () => {
    expect(isSlug('Region.Server')).toBe(false); // uppercase
    expect(isSlug('-leading')).toBe(false);
    expect(isSlug('has space')).toBe(false);
    expect(isSlug('a'.repeat(129))).toBe(false);
    expect(isSlug('')).toBe(false);
    expect(() => assertSlug('Bad', 'region.slug')).toThrow(/region\.slug/);
  });
});
