import { describe, expect, it } from 'vitest';

import {
  ago,
  capabilityPhrase,
  duration,
  label,
  money,
  shortId,
  verdictOf,
  verdictText,
  verdictTone,
} from './labels';

describe('label', () => {
  it('translates known enum values and passes unknown ones through', () => {
    expect(label.activity('reasoning')).toBe('推理中');
    expect(label.health('degraded')).toBe('降级');
    expect(label.regionKind('service')).toBe('服务');
    expect(label.connection('live')).toBe('实时');
    // An enum the server adds later must stay readable rather than turn into "undefined".
    expect(label.activity('summarising')).toBe('summarising');
  });

  it('renders missing values as an em dash instead of empty text', () => {
    expect(label.activity(null)).toBe('—');
    expect(label.health(undefined)).toBe('—');
    expect(label.risk('')).toBe('—');
  });

  it('maps tones and falls back to mute so a chip never gets an invalid class', () => {
    expect(label.healthTone('healthy')).toBe('teal');
    expect(label.healthTone('degraded')).toBe('amber');
    expect(label.healthTone('unknown-value')).toBe('mute');
    expect(label.taskTone(null)).toBe('mute');
  });
});

describe('capabilityPhrase', () => {
  it('drops the version suffix and flattens dots', () => {
    expect(capabilityPhrase('code.task.execute.v1')).toBe('code task execute');
    expect(capabilityPhrase('browser.read.v12')).toBe('browser read');
  });

  it('keeps names without a version untouched', () => {
    expect(capabilityPhrase('code.task.execute')).toBe('code task execute');
  });
});

describe('shortId', () => {
  it('keeps the tail of a long id, which is the part that differs', () => {
    expect(shortId('01a236b3-f3b7-76d3-b736-95a4460b71a3', 8)).toBe('460b71a3');
  });

  it('returns short ids whole and missing ids as an em dash', () => {
    expect(shortId('task-1')).toBe('task-1');
    expect(shortId(null)).toBe('—');
  });
});

describe('money', () => {
  it('treats the server value as minor units', () => {
    expect(money(0)).toBe('0');
    expect(money(50)).toBe('¥0.50');
    expect(money(123_456)).toBe('¥1234.56');
  });

  it('renders unknown cost as an em dash rather than zero', () => {
    expect(money(null)).toBe('—');
    expect(money(undefined)).toBe('—');
  });
});

describe('ago', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const at = (seconds: number) => new Date(now - seconds * 1000).toISOString();

  it('picks the unit by magnitude', () => {
    expect(ago(at(5), now)).toBe('5 秒前');
    expect(ago(at(90), now)).toBe('2 分钟前');
    expect(ago(at(3 * 3600), now)).toBe('3 小时前');
    expect(ago(at(3 * 86_400), now)).toBe('3 天前');
  });

  it('clamps clock skew to zero instead of printing a negative age', () => {
    expect(ago(at(-30), now)).toBe('0 秒前');
  });

  it('handles missing and unparseable timestamps', () => {
    expect(ago(null, now)).toBe('—');
    expect(ago('not a date', now)).toBe('—');
  });
});

describe('duration', () => {
  it('formats seconds, minutes, hours and days', () => {
    expect(duration(45)).toBe('45 秒');
    expect(duration(120)).toBe('2 分钟');
    expect(duration(7200)).toBe('2 小时');
    expect(duration(159_209)).toBe('1 天 20 小时');
    expect(duration(86_400)).toBe('1 天');
  });

  it('renders missing durations as an em dash', () => {
    expect(duration(null)).toBe('—');
  });
});

/**
 * The judge verdict.
 *
 * The bug this pins down: the judge answers with the strings `pass` / `fail`, and the detail panel
 * compared them against `true`. Every verified task therefore showed "有据 否 / 达标 否" next to
 * five green checks. Reading the real value is not enough on its own — an unanswered question must
 * not be shown as a "no".
 */
describe('verdict', () => {
  it('reads the strings the judge actually writes', () => {
    expect(verdictOf('pass')).toBe('pass');
    expect(verdictOf('fail')).toBe('fail');
  });

  it('still reads a boolean from an older stored result', () => {
    expect(verdictOf(true)).toBe('pass');
    expect(verdictOf(false)).toBe('fail');
  });

  it('keeps an unanswered or unparseable question distinct from a refusal', () => {
    expect(verdictOf(null)).toBe('unknown');
    expect(verdictOf(undefined)).toBe('unknown');
    expect(verdictOf('maybe')).toBe('unknown');
    expect(verdictText('unknown')).toBe('未判');
    expect(verdictTone('unknown')).toBe('');
  });

  it('gives a pass and a fail different tones', () => {
    expect(verdictTone('pass')).toBe('chip-teal');
    expect(verdictTone('fail')).toBe('chip-rose');
    expect(verdictText('pass')).toBe('是');
    expect(verdictText('fail')).toBe('否');
  });
});
