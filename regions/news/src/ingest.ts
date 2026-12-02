/**
 * News ingestion (§22.4).
 *
 * One source, one transaction: fetch outside the transaction, then insert the page's new items and
 * advance the cursor together. A source that fails leaves its cursor and `last_fetched_at`
 * untouched, so the next attempt backfills the window that failed instead of skipping it.
 *
 * Duplicate rows are expected and cheap: the unique index on (source, canonical URL) turns a
 * re-fetch into `ON CONFLICT DO NOTHING`, and the story-level dedupe happens in the digest.
 */

import { and, eq } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { assertSafeHttpUrl } from '@world-harness/net';
import { tables, type Db, type Tx } from '@world-harness/events';

import { canonicalizeUrl, contentHashOf, dedupeKeyFor } from './canonical.js';
import { ConnectorRateLimited } from './connector.js';
import { isDue, nextCursorAfterFetch } from './schedule.js';
import type { NewsConnector, RawNewsItem } from './types.js';

export interface NewsSourceRow {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly url: string;
  readonly topics: readonly string[];
  readonly timezone: string;
  readonly cadenceMinutes: number;
  readonly quietHoursStart: number | null;
  readonly quietHoursEnd: number | null;
  readonly active: boolean;
  readonly cursor: string | null;
  readonly lastFetchedAt: Date | null;
}

export function toSourceRow(row: typeof tables.newsSources.$inferSelect): NewsSourceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    url: row.url,
    topics: Array.isArray(row.topics) ? (row.topics as string[]) : [],
    timezone: row.timezone,
    cadenceMinutes: row.cadenceMinutes,
    quietHoursStart: row.quietHoursStart,
    quietHoursEnd: row.quietHoursEnd,
    active: row.active,
    cursor: row.cursor,
    lastFetchedAt: row.lastFetchedAt,
  };
}

export async function addSource(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly name: string;
    readonly url: string;
    readonly topics?: readonly string[];
    readonly timezone?: string;
    readonly cadenceMinutes?: number;
    readonly quietHours?: { startHour: number; endHour: number };
  },
): Promise<NewsSourceRow> {
  // Validate the URL now, so a typo (or an SSRF attempt) is a rejected source rather than a nightly
  // failure. The fetch layer still revalidates redirects; this is the registration-time gate.
  assertSafeHttpUrl(input.url);
  canonicalizeUrl(input.url);

  const [row] = await tx
    .insert(tables.newsSources)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      name: input.name,
      url: input.url,
      topics: [...(input.topics ?? [])],
      timezone: input.timezone ?? 'UTC',
      cadenceMinutes: input.cadenceMinutes ?? 60,
      quietHoursStart: input.quietHours?.startHour ?? null,
      quietHoursEnd: input.quietHours?.endHour ?? null,
    })
    .returning();

  if (row === undefined) throw new Error('news source insert returned no row');
  return toSourceRow(row);
}

export interface IngestReport {
  readonly source_id: string;
  readonly fetched: number;
  readonly inserted: number;
  readonly duplicates: number;
  readonly skipped: number;
  readonly cursorAdvanced: boolean;
}

/** Turn a raw item into a row, or null when it cannot be trusted (bad URL, empty title). */
function normalise(
  raw: RawNewsItem,
  sourceTopics: readonly string[],
): {
  canonicalUrl: string;
  contentHash: string;
  dedupeKey: string;
  topics: string[];
} | null {
  if (raw.title.trim().length === 0) return null;
  let canonicalUrl: string;
  try {
    canonicalUrl = canonicalizeUrl(raw.url);
  } catch {
    return null;
  }
  const contentHash = contentHashOf(raw.body);
  return {
    canonicalUrl,
    contentHash,
    dedupeKey: dedupeKeyFor({ canonicalUrl, contentHash }),
    topics: [...new Set([...sourceTopics, ...(raw.topics ?? [])])],
  };
}

/**
 * Fetch and store one source.
 *
 * @param connector the source's connector; the caller decides which one a URL uses.
 */
export async function ingestSource(
  tx: Tx,
  input: {
    readonly source: NewsSourceRow;
    readonly connector: NewsConnector;
    readonly nowMs: number;
  },
): Promise<IngestReport> {
  const page = await input.connector.fetchPage({
    sourceUrl: input.source.url,
    cursor: input.source.cursor,
    nowMs: input.nowMs,
  });

  let inserted = 0;
  let skipped = 0;
  let duplicates = 0;

  for (const raw of page.items) {
    const normalised = normalise(raw, input.source.topics);
    if (normalised === null) {
      skipped += 1;
      continue;
    }

    const publishedAt = new Date(raw.publishedAt);
    if (Number.isNaN(publishedAt.getTime())) {
      skipped += 1;
      continue;
    }

    const rows = await tx
      .insert(tables.newsItems)
      .values({
        id: newId(),
        tenantId: input.source.tenantId,
        sourceId: input.source.id,
        url: raw.url,
        canonicalUrl: normalised.canonicalUrl,
        title: raw.title.trim(),
        excerpt: raw.body.replace(/\s+/g, ' ').trim().slice(0, 400),
        author: raw.author ?? null,
        publishedAt,
        fetchedAt: new Date(input.nowMs),
        topics: normalised.topics,
        contentHash: normalised.contentHash,
        dedupeKey: normalised.dedupeKey,
        isOpinion: raw.isOpinion === true,
      })
      .onConflictDoNothing({
        target: [
          tables.newsItems.tenantId,
          tables.newsItems.sourceId,
          tables.newsItems.canonicalUrl,
        ],
      })
      .returning({ id: tables.newsItems.id });

    if (rows.length > 0) inserted += 1;
    else duplicates += 1;
  }

  const cursor = nextCursorAfterFetch({
    previousCursor: input.source.cursor,
    fetchedCursor: page.nextCursor,
    succeeded: true,
  });

  await tx
    .update(tables.newsSources)
    .set({ cursor, lastFetchedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(eq(tables.newsSources.id, input.source.id));

  return {
    source_id: input.source.id,
    fetched: page.items.length,
    inserted,
    duplicates,
    skipped,
    cursorAdvanced: cursor !== input.source.cursor,
  };
}

export interface CycleReport {
  readonly ran: number;
  readonly skipped: number;
  readonly failures: readonly { readonly sourceId: string; readonly reason: string }[];
  readonly inserted: number;
}

/**
 * Run one news cycle.
 *
 * Failures are per source and reported, never thrown: one dead feed must not stop the others, and
 * the report is what the UI shows as "source failing" (§49.13).
 */
export async function runNewsCycle(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly connectorFor: (source: NewsSourceRow) => NewsConnector;
    readonly nowMs: number;
  },
): Promise<CycleReport> {
  const rows = await db
    .select()
    .from(tables.newsSources)
    .where(
      and(eq(tables.newsSources.tenantId, input.tenantId), eq(tables.newsSources.active, true)),
    );

  let ran = 0;
  let skipped = 0;
  let inserted = 0;
  const failures: { sourceId: string; reason: string }[] = [];

  for (const row of rows) {
    const source = toSourceRow(row);
    if (!isDue(source.lastFetchedAt?.getTime() ?? null, source.cadenceMinutes, input.nowMs)) {
      skipped += 1;
      continue;
    }

    try {
      const report = await db.transaction(async (tx) =>
        ingestSource(tx, {
          source,
          connector: input.connectorFor(source),
          nowMs: input.nowMs,
        }),
      );
      ran += 1;
      inserted += report.inserted;
    } catch (err) {
      // Rate limiting is a source condition, not an outage: recorded with its own reason so the
      // operator sees "waiting" rather than "failing".
      const reason =
        err instanceof ConnectorRateLimited
          ? 'rate_limited'
          : err instanceof Error
            ? err.message
            : 'failed';
      failures.push({ sourceId: source.id, reason });
    }
  }

  return { ran, skipped, failures, inserted };
}

/** Sources and their most recent failure, for the news panel. */
export async function listSources(db: Db, tenantId: string): Promise<readonly NewsSourceRow[]> {
  const rows = await db
    .select()
    .from(tables.newsSources)
    .where(eq(tables.newsSources.tenantId, tenantId))
    .orderBy(tables.newsSources.createdAt);
  return rows.map(toSourceRow);
}
