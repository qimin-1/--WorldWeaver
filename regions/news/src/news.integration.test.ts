/**
 * News region integration tests against PostgreSQL (§22.4, §49.13).
 *
 * The gates: a re-run does not duplicate items; the same story from two sources appears once with
 * both sources named; a second delivery on the same local day is refused; quiet hours postpone
 * delivery without losing items; a failing source keeps its cursor.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import { FixtureConnector } from './connector.js';
import { deliverDigest, listDigests } from './digest-store.js';
import { addSource, runNewsCycle } from './ingest.js';
import type { RawNewsItem } from './types.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const FEED = 'https://news.example.invalid/feed.json';
const OTHER_FEED = 'https://other.example.invalid/feed.json';

function raw(overrides: Partial<RawNewsItem> & { url: string }): RawNewsItem {
  return {
    title: 'A headline',
    body: 'Body text of the article.',
    publishedAt: '2026-12-02T01:00:00.000Z',
    ...overrides,
  };
}

describe.skipIf(!hasTestDatabase)('news region (§22.4)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
  });

  it('ingests a feed, and a re-run adds nothing', async () => {
    await db.transaction(async (tx) =>
      addSource(tx, { tenantId, name: 'Example News', url: FEED, topics: ['tech'] }),
    );

    const connector = new FixtureConnector({
      [FEED]: [raw({ url: 'https://news.example.invalid/a?utm_source=x' })],
    });

    const first = await runNewsCycle(db, {
      tenantId,
      connectorFor: () => connector,
      nowMs: Date.parse('2026-12-02T02:00:00Z'),
    });
    expect(first.ran).toBe(1);
    expect(first.inserted).toBe(1);
    expect(first.failures).toHaveLength(0);

    const second = await runNewsCycle(db, {
      tenantId,
      connectorFor: () => connector,
      nowMs: Date.parse('2026-12-02T04:00:00Z'),
    });
    // Cadence (60 min) has elapsed, so the source is fetched again — and inserts nothing.
    expect(second.ran).toBe(1);
    expect(second.inserted).toBe(0);

    const items = await db
      .select()
      .from(tables.newsItems)
      .where(eq(tables.newsItems.tenantId, tenantId));
    expect(items).toHaveLength(1);
  });

  it('respects cadence: a source fetched recently is skipped', async () => {
    await db.transaction(async (tx) =>
      addSource(tx, { tenantId, name: 'Example News', url: FEED, cadenceMinutes: 120 }),
    );
    const connector = new FixtureConnector({
      [FEED]: [raw({ url: 'https://news.example.invalid/a' })],
    });

    const t0 = Date.parse('2026-12-02T02:00:00Z');
    await runNewsCycle(db, { tenantId, connectorFor: () => connector, nowMs: t0 });
    const again = await runNewsCycle(db, {
      tenantId,
      connectorFor: () => connector,
      nowMs: t0 + 60_000,
    });
    expect(again.skipped).toBe(1);
    expect(again.ran).toBe(0);
  });

  it('groups one story reported by two sources, keeping both names', async () => {
    await db.transaction(async (tx) =>
      addSource(tx, { tenantId, name: 'Alpha', url: FEED, timezone: 'UTC' }),
    );
    await db.transaction(async (tx) =>
      addSource(tx, { tenantId, name: 'Beta', url: OTHER_FEED, timezone: 'UTC' }),
    );

    const body = 'The same syndicated article text.';
    const connector = new FixtureConnector({
      [FEED]: [raw({ url: 'https://news.example.invalid/story', body, title: 'A launch' })],
      [OTHER_FEED]: [raw({ url: 'https://other.example.invalid/story', body, title: 'A launch' })],
    });

    const now = Date.parse('2026-12-02T06:00:00Z');
    await runNewsCycle(db, { tenantId, connectorFor: () => connector, nowMs: now });

    const delivery = await deliverDigest(db, { tenantId, timezone: 'UTC', nowMs: now });
    expect(delivery.delivered).toBe(true);
    const facts = delivery.digest?.facts ?? [];
    expect(facts).toHaveLength(1);
    expect(facts[0]!.also_reported_by).toHaveLength(1);
    expect([facts[0]!.source, ...facts[0]!.also_reported_by].sort()).toEqual(['Alpha', 'Beta']);
  });

  it('does not deliver a second digest on the same local day', async () => {
    await db.transaction(async (tx) => addSource(tx, { tenantId, name: 'Alpha', url: FEED }));
    const connector = new FixtureConnector({
      [FEED]: [raw({ url: 'https://news.example.invalid/a' })],
    });
    const now = Date.parse('2026-12-02T06:00:00Z');
    await runNewsCycle(db, { tenantId, connectorFor: () => connector, nowMs: now });

    const first = await deliverDigest(db, { tenantId, timezone: 'UTC', nowMs: now });
    expect(first.delivered).toBe(true);

    const second = await deliverDigest(db, { tenantId, timezone: 'UTC', nowMs: now + 60_000 });
    expect(second).toMatchObject({ delivered: false, reason: 'already_delivered' });

    expect(await listDigests(db, tenantId)).toHaveLength(1);
  });

  it('suppresses delivery in quiet hours without losing the items', async () => {
    await db.transaction(async (tx) => addSource(tx, { tenantId, name: 'Alpha', url: FEED }));
    const connector = new FixtureConnector({
      [FEED]: [raw({ url: 'https://news.example.invalid/a' })],
    });
    // 23:00 UTC.
    const now = Date.parse('2026-12-02T23:00:00Z');
    await runNewsCycle(db, { tenantId, connectorFor: () => connector, nowMs: now });

    const quiet = await deliverDigest(db, {
      tenantId,
      timezone: 'UTC',
      nowMs: now,
      quietHours: { startHour: 22, endHour: 7 },
    });
    expect(quiet).toMatchObject({ delivered: false, reason: 'quiet_hours' });

    // The next morning the items are still unnotified and go out.
    const morning = await deliverDigest(db, {
      tenantId,
      timezone: 'UTC',
      nowMs: Date.parse('2026-12-03T08:00:00Z'),
      quietHours: { startHour: 22, endHour: 7 },
    });
    expect(morning.delivered).toBe(true);
  });

  it('reports a failing source without stopping the others, and keeps its cursor', async () => {
    const failing = await db.transaction(async (tx) =>
      addSource(tx, { tenantId, name: 'Broken', url: 'https://broken.example.invalid/feed' }),
    );
    await db.transaction(async (tx) => addSource(tx, { tenantId, name: 'Alpha', url: FEED }));

    const connector = new FixtureConnector({
      [FEED]: [raw({ url: 'https://news.example.invalid/a' })],
    });
    const report = await runNewsCycle(db, {
      tenantId,
      nowMs: Date.parse('2026-12-02T06:00:00Z'),
      connectorFor: (source) => {
        if (source.url === 'https://broken.example.invalid/feed') {
          return {
            kind: 'broken',
            fetchPage: async () => {
              throw new Error('upstream 500');
            },
          };
        }
        return connector;
      },
    });

    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]!.reason).toContain('500');
    expect(report.ran).toBe(1);

    const [row] = await db
      .select()
      .from(tables.newsSources)
      .where(eq(tables.newsSources.id, failing.id));
    expect(row?.cursor).toBeNull();
    expect(row?.lastFetchedAt).toBeNull();
  });

  it('keeps opinion items out of the facts section', async () => {
    await db.transaction(async (tx) => addSource(tx, { tenantId, name: 'Alpha', url: FEED }));
    const connector = new FixtureConnector({
      [FEED]: [
        raw({
          url: 'https://news.example.invalid/fact',
          title: 'Fact: a thing happened',
          body: 'A neutral report of an event.',
        }),
        raw({
          url: 'https://news.example.invalid/opinion',
          title: 'Opinion: what it means',
          body: 'The author argues this matters for reasons.',
          isOpinion: true,
        }),
      ],
    });
    const now = Date.parse('2026-12-02T06:00:00Z');
    await runNewsCycle(db, { tenantId, connectorFor: () => connector, nowMs: now });

    const delivery = await deliverDigest(db, { tenantId, timezone: 'UTC', nowMs: now });
    expect(delivery.digest?.facts.map((entry) => entry.title)).toEqual(['Fact: a thing happened']);
    expect(delivery.digest?.opinions.map((entry) => entry.title)).toEqual([
      'Opinion: what it means',
    ]);
  });
});
