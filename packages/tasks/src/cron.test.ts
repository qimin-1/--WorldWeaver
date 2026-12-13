/**
 * Cron evaluation (WH-SPEC-001 §12.7).
 *
 * The cases that matter are the ones a scheduler gets wrong quietly: a timezone that changes
 * the instant, a spring-forward hour that does not exist, a day-of-month/day-of-week pair that
 * must union rather than intersect, and "next" that must never return the instant it was given.
 */

import { describe, expect, it } from 'vitest';

import {
  instantOfLocal,
  nextCronOccurrence,
  parseCron,
  startOfLocalDay,
  zonedParts,
} from './cron.js';

const at = (iso: string): number => Date.parse(iso);

describe('parseCron', () => {
  it('reads the common shapes', () => {
    const everyFive = parseCron('*/5 * * * *');
    expect([...everyFive.minutes].sort((a, b) => a - b)).toEqual([
      0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55,
    ]);
    expect(everyFive.hours.size).toBe(24);
    expect(everyFive.domRestricted).toBe(false);
    expect(everyFive.dowRestricted).toBe(false);

    const weekdays = parseCron('30 9 * * 1-5');
    expect([...weekdays.daysOfWeek].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(weekdays.minutes.has(30)).toBe(true);
    expect(weekdays.hours.has(9)).toBe(true);
    expect(weekdays.dowRestricted).toBe(true);

    const named = parseCron('0 0 1 jan *');
    expect(named.months.has(1)).toBe(true);
    expect(named.daysOfMonth.has(1)).toBe(true);

    const list = parseCron('0,15,45 * * * *');
    expect([...list.minutes].sort((a, b) => a - b)).toEqual([0, 15, 45]);
  });

  it('accepts 7 as Sunday and treats it as 0', () => {
    expect(parseCron('0 0 * * 7').daysOfWeek.has(0)).toBe(true);
    expect(parseCron('0 0 * * sun').daysOfWeek.has(0)).toBe(true);
  });

  it('reads a single value with a step as "from here to the end"', () => {
    const fields = parseCron('5/20 * * * *');
    expect([...fields.minutes].sort((a, b) => a - b)).toEqual([5, 25, 45]);
  });

  it('refuses an expression it cannot evaluate, with the field named', () => {
    expect(() => parseCron('* * * *')).toThrow(/five fields/);
    expect(() => parseCron('60 * * * *')).toThrow(/field 1/);
    expect(() => parseCron('* 24 * * *')).toThrow(/field 2/);
    expect(() => parseCron('* * 0 * *')).toThrow(/field 3/);
    expect(() => parseCron('* * * 13 *')).toThrow(/field 4/);
    expect(() => parseCron('* * * * 8')).toThrow(/field 5/);
    expect(() => parseCron('*/0 * * * *')).toThrow(/step/);
    expect(() => parseCron('5-1 * * * *')).toThrow(/outside/);
    expect(() => parseCron('a * * * *')).toThrow(/not a value/);
    expect(() => parseCron('1-2-3 * * * *')).toThrow(/not a range/);
    expect(() => parseCron('1,, * * * *')).toThrow(/empty entry/);
  });
});

describe('nextCronOccurrence', () => {
  it('is strictly after the instant it is given', () => {
    const fields = parseCron('0 * * * *');
    const exactly = at('2026-12-05T10:00:00.000Z');
    expect(nextCronOccurrence(fields, 'UTC', exactly)).toBe(at('2026-12-05T11:00:00.000Z'));
  });

  it('evaluates in the schedule timezone, not the server timezone', () => {
    const fields = parseCron('0 9 * * *');
    // 09:00 in Shanghai is 01:00 UTC.
    expect(nextCronOccurrence(fields, 'Asia/Shanghai', at('2026-12-05T00:00:00.000Z'))).toBe(
      at('2026-12-05T01:00:00.000Z'),
    );
    expect(nextCronOccurrence(fields, 'UTC', at('2026-12-05T00:00:00.000Z'))).toBe(
      at('2026-12-05T09:00:00.000Z'),
    );
  });

  it('skips a day whose date does not match, without walking it minute by minute', () => {
    const fields = parseCron('0 0 1 * *');
    // From the 1st at exactly midnight, the next firing is a month later, not the same instant.
    expect(nextCronOccurrence(fields, 'UTC', at('2026-12-01T00:00:00.000Z'))).toBe(
      at('2027-01-01T00:00:00.000Z'),
    );
    expect(nextCronOccurrence(fields, 'UTC', at('2026-12-31T12:00:00.000Z'))).toBe(
      at('2027-01-01T00:00:00.000Z'),
    );
  });

  it('unions day-of-month and day-of-week when both are restricted', () => {
    // The 1st of the month OR any Monday.
    const fields = parseCron('0 0 1 * 1');
    const from = at('2026-12-02T00:00:00.000Z');
    // 2026-12-07 is a Monday; 2026-12-01 has already passed.
    expect(nextCronOccurrence(fields, 'UTC', from)).toBe(at('2026-12-07T00:00:00.000Z'));
    // From the 30th, the next match is the 1st, not the following Monday.
    expect(nextCronOccurrence(fields, 'UTC', at('2026-12-30T00:00:00.000Z'))).toBe(
      at('2027-01-01T00:00:00.000Z'),
    );
  });

  it('intersects nothing: two wildcards match every day', () => {
    const fields = parseCron('0 12 * * *');
    expect(nextCronOccurrence(fields, 'UTC', at('2026-12-05T00:00:00.000Z'))).toBe(
      at('2026-12-05T12:00:00.000Z'),
    );
  });

  it('carries a spring-forward gap forward instead of inventing a time', () => {
    // America/New_York 2026-03-08: local 02:00–02:59 does not exist. A `*/5` expression must
    // not lose the hour: it fires at the first matching minute that does exist.
    const everyFive = parseCron('*/5 * * * *');
    const next = nextCronOccurrence(everyFive, 'America/New_York', at('2026-03-08T06:59:00.000Z'));
    expect(next).not.toBeNull();
    // 06:59Z is 01:59 EST; the next matching minute that exists is 03:00 EDT = 07:00Z.
    expect(new Date(next!).toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });

  it('skips a due time that does not exist, and says so by firing the next day', () => {
    // `30 2 * * *` asks for a local minute that 2026-03-08 never has. There is no instant to
    // fire at, so the honest answer is the next day — never a fabricated 02:30.
    const fields = parseCron('30 2 * * *');
    const next = nextCronOccurrence(fields, 'America/New_York', at('2026-03-08T06:00:00.000Z'));
    expect(new Date(next!).toISOString()).toBe('2026-03-09T06:30:00.000Z');
  });

  it('fires once on a fall-back day, on the first occurrence', () => {
    // America/New_York 2026-11-01: local 01:00–01:59 happens twice (05:00Z and 06:00Z).
    const fields = parseCron('30 1 * * *');
    const next = nextCronOccurrence(fields, 'America/New_York', at('2026-11-01T04:00:00.000Z'));
    expect(next).not.toBeNull();
    expect(new Date(next!).toISOString()).toBe('2026-11-01T05:30:00.000Z');
    // Asking again from that instant must not return the repeated hour.
    const after = nextCronOccurrence(fields, 'America/New_York', next!);
    expect(new Date(after!).toISOString()).toBe('2026-11-02T06:30:00.000Z');
  });

  it('returns null rather than looping forever on an expression that cannot fire', () => {
    // 30 February never occurs; the search is bounded.
    const fields = parseCron('0 0 30 2 *');
    expect(nextCronOccurrence(fields, 'UTC', at('2026-01-01T00:00:00.000Z'))).toBeNull();
  });
});

describe('timezone primitives', () => {
  it('reads local parts in the given zone', () => {
    const parts = zonedParts(at('2026-12-05T01:30:00.000Z'), 'Asia/Shanghai');
    expect(parts).toMatchObject({ year: 2026, month: 12, day: 5, hour: 9, minute: 30 });
    // 2026-12-05 is a Saturday.
    expect(parts.weekday).toBe(6);
  });

  it('reports midnight as hour 0, not 24', () => {
    expect(zonedParts(at('2026-12-05T00:00:00.000Z'), 'UTC').hour).toBe(0);
    expect(zonedParts(at('2026-12-04T16:00:00.000Z'), 'Asia/Shanghai').hour).toBe(0);
  });

  it('maps a local time to its instant, and says so when it does not exist', () => {
    expect(
      instantOfLocal({ year: 2026, month: 12, day: 5, hour: 9, minute: 0 }, 'Asia/Shanghai'),
    ).toBe(at('2026-12-05T01:00:00.000Z'));
    expect(
      instantOfLocal({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, 'America/New_York'),
    ).toBeNull();
  });

  it('finds the start of the local day', () => {
    expect(startOfLocalDay(at('2026-12-05T01:30:00.000Z'), 'Asia/Shanghai')).toBe(
      at('2026-12-04T16:00:00.000Z'),
    );
    expect(startOfLocalDay(at('2026-12-05T23:30:00.000Z'), 'UTC')).toBe(
      at('2026-12-05T00:00:00.000Z'),
    );
  });

  it('refuses a timezone this runtime cannot evaluate', () => {
    expect(() => zonedParts(Date.now(), 'Not/AZone')).toThrow(/IANA/);
  });
});
