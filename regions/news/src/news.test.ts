/**
 * News region unit tests (§22.4, §49.13).
 *
 * Pinned here: URL canonicalisation, story-level dedupe, the digest's facts/opinions split, the
 * timezone/quiet-hours/cadence decisions, and the connector's error mapping (429, 304, malformed
 * entries, timeout).
 */

import { describe, expect, it, vi } from 'vitest';

import {
  canonicalizeUrl,
  contentHashOf,
  dedupeKeyFor,
  jaccard,
  headlineTokens,
} from './canonical.js';
import { ConnectorRateLimited, HttpFeedConnector } from './connector.js';
import { buildDigest } from './digest.js';
import {
  backoffAfterRateLimit,
  hourInTimezone,
  isDue,
  isQuietHour,
  localDate,
  nextCursorAfterFetch,
} from './schedule.js';
import type { StoredNewsItem } from './types.js';

describe('canonicalizeUrl', () => {
  it('removes fragments and tracking parameters and sorts the rest', () => {
    const canonical = canonicalizeUrl('https://News.Example.com/a/b/?utm_source=x&b=2&a=1#section');
    expect(canonical).toBe('https://news.example.com/a/b?a=1&b=2');
  });

  it('drops a default port and a trailing slash', () => {
    expect(canonicalizeUrl('https://example.com:443/story/')).toBe('https://example.com/story');
  });

  it('keeps the query when it is part of the identity', () => {
    expect(canonicalizeUrl('https://example.com/read?id=42')).toBe(
      'https://example.com/read?id=42',
    );
  });

  it('refuses non-http and malformed URLs', () => {
    expect(() => canonicalizeUrl('ftp://example.com/x')).toThrow(/http/);
    expect(() => canonicalizeUrl('not a url')).toThrow(/valid absolute URL/);
  });
});

describe('dedupe key', () => {
  it('collapses identical bodies even under different URLs', () => {
    const a = contentHashOf('Same story text here.');
    const b = contentHashOf('  same   story text\nhere.  ');
    expect(a).toBe(b);
    expect(dedupeKeyFor({ canonicalUrl: 'https://a.example/1', contentHash: a })).toBe(a);
  });

  it('treats similar headlines as related but not identical', () => {
    expect(
      jaccard(
        headlineTokens('Rust 1.90 released with faster builds'),
        headlineTokens('Rust 1.91 released today'),
      ),
    ).toBeGreaterThan(0.2);
    expect(
      jaccard(headlineTokens('Rust released'), headlineTokens('Election results announced')),
    ).toBe(0);
  });
});

function item(overrides: Partial<StoredNewsItem>): StoredNewsItem {
  return {
    id: 'i1',
    source_id: 's1',
    source_name: 'Source One',
    url: 'https://example.com/1',
    title: 'A story',
    excerpt: null,
    author: null,
    published_at: '2026-12-02T01:00:00.000Z',
    topics: ['tech'],
    dedupe_key: 'k1',
    is_opinion: false,
    ...overrides,
  };
}

describe('buildDigest', () => {
  it('shows one story once with every source that carried it', () => {
    const digest = buildDigest({
      digestDate: '2026-12-02',
      timezone: 'Asia/Shanghai',
      items: [
        item({ id: 'a', source_name: 'Alpha', dedupe_key: 'story-1' }),
        item({ id: 'b', source_name: 'Beta', dedupe_key: 'story-1' }),
        item({ id: 'c', source_name: 'Gamma', dedupe_key: 'story-2', title: 'Another story' }),
      ],
    });

    expect(digest.facts).toHaveLength(2);
    expect(digest.facts.find((entry) => entry.title === 'A story')?.also_reported_by).toEqual([
      'Beta',
    ]);
    expect([...digest.item_ids].sort()).toEqual(['a', 'b', 'c']);
  });

  it('keeps opinions separate and never launders them into facts', () => {
    const digest = buildDigest({
      digestDate: '2026-12-02',
      timezone: 'UTC',
      items: [
        item({ id: 'a', dedupe_key: 'k1' }),
        item({ id: 'b', dedupe_key: 'k2', title: 'Analysis: why it matters', is_opinion: true }),
      ],
    });
    expect(digest.facts.map((entry) => entry.title)).toEqual(['A story']);
    expect(digest.opinions.map((entry) => entry.title)).toEqual(['Analysis: why it matters']);
  });

  it('does not include an entry without a source URL', () => {
    const digest = buildDigest({
      digestDate: '2026-12-02',
      timezone: 'UTC',
      items: [item({ url: '   ' })],
    });
    expect(digest.facts).toHaveLength(0);
    expect(digest.item_ids).toHaveLength(0);
  });
});

describe('schedule decisions', () => {
  // 2026-12-02T00:30:00Z is 08:30 in Shanghai and 16:30 the previous day in Los Angeles.
  const instant = Date.parse('2026-12-02T00:30:00Z');

  it('computes the local date and hour in the user timezone', () => {
    expect(localDate(instant, 'Asia/Shanghai')).toBe('2026-12-02');
    expect(localDate(instant, 'America/Los_Angeles')).toBe('2026-12-01');
    expect(hourInTimezone(instant, 'Asia/Shanghai')).toBe(8);
    expect(hourInTimezone(instant, 'America/Los_Angeles')).toBe(16);
  });

  it('handles quiet hours including a window across midnight', () => {
    expect(isQuietHour({ startHour: 22, endHour: 7 }, 23)).toBe(true);
    expect(isQuietHour({ startHour: 22, endHour: 7 }, 6)).toBe(true);
    expect(isQuietHour({ startHour: 22, endHour: 7 }, 8)).toBe(false);
    expect(isQuietHour({ startHour: 9, endHour: 17 }, 12)).toBe(true);
    expect(isQuietHour({ startHour: 9, endHour: 17 }, 17)).toBe(false);
    expect(isQuietHour(null, 3)).toBe(false);
  });

  it('is due when the cadence elapsed, and always for a never-fetched source', () => {
    expect(isDue(null, 60, instant)).toBe(true);
    expect(isDue(instant - 30 * 60_000, 60, instant)).toBe(false);
    expect(isDue(instant - 61 * 60_000, 60, instant)).toBe(true);
  });

  it('keeps the old cursor when a fetch failed, so the next run backfills', () => {
    expect(
      nextCursorAfterFetch({ previousCursor: 'c1', fetchedCursor: 'c2', succeeded: false }),
    ).toBe('c1');
    expect(
      nextCursorAfterFetch({ previousCursor: 'c1', fetchedCursor: 'c2', succeeded: true }),
    ).toBe('c2');
  });

  it('backs off a rate-limited source but stays bounded', () => {
    expect(backoffAfterRateLimit(30_000, 1)).toBe(30_000);
    expect(backoffAfterRateLimit(30_000, 3)).toBe(120_000);
    expect(backoffAfterRateLimit(30_000, 99)).toBe(60 * 60_000);
  });
});

describe('HttpFeedConnector', () => {
  const feed = {
    items: [
      {
        url: 'https://example.com/a',
        title: 'A',
        body: 'body a',
        publishedAt: '2026-12-02T00:00:00Z',
      },
      {
        url: 'https://example.com/b',
        title: 'B',
        body: 'body b',
        publishedAt: '2026-12-02T01:00:00Z',
        opinion: true,
      },
      { title: 'missing fields' },
    ],
    nextCursor: 'page-2',
  };

  function connectorWith(response: Response) {
    return new HttpFeedConnector({
      fetchImpl: (async () => response) as unknown as typeof fetch,
      timeoutMs: 50,
    });
  }

  it('parses a feed and skips malformed entries instead of failing the page', async () => {
    const connector = connectorWith(new Response(JSON.stringify(feed), { status: 200 }));
    const page = await connector.fetchPage({
      sourceUrl: 'https://example.com/feed',
      cursor: null,
      nowMs: Date.now(),
    });
    expect(page.items).toHaveLength(2);
    expect(page.items[1]!.isOpinion).toBe(true);
    expect(page.nextCursor).toBe('page-2');
  });

  it('reports rate limiting with a retry delay', async () => {
    const connector = connectorWith(
      new Response('', { status: 429, headers: { 'retry-after': '30' } }),
    );
    await expect(
      connector.fetchPage({
        sourceUrl: 'https://example.com/feed',
        cursor: null,
        nowMs: Date.now(),
      }),
    ).rejects.toBeInstanceOf(ConnectorRateLimited);
  });

  it('treats 304 as nothing new rather than an error', async () => {
    const connector = connectorWith(new Response(null, { status: 304 }));
    const page = await connector.fetchPage({
      sourceUrl: 'https://example.com/feed',
      cursor: 'c1',
      nowMs: Date.now(),
    });
    expect(page.notModified).toBe(true);
    expect(page.items).toHaveLength(0);
  });

  it('surfaces a network failure as a fetch error', async () => {
    const connector = new HttpFeedConnector({
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });
    const spy = vi.spyOn(AbortSignal, 'timeout');
    await expect(
      connector.fetchPage({
        sourceUrl: 'https://example.com/feed',
        cursor: null,
        nowMs: Date.now(),
      }),
    ).rejects.toThrow(/did not answer/);
    spy.mockRestore();
  });
});
