/**
 * Digest delivery (§22.4, §49.13).
 *
 * Delivery rules that the gate checks:
 *
 *  - **No duplicate notification.** A digest is keyed by (tenant, local date, timezone), so a
 *    retried run on the same day returns the existing digest instead of sending again. Items are
 *    marked notified in the same transaction.
 *  - **Quiet hours suppress delivery, not collection.** The user still gets the items in the next
 *    window; nothing is dropped.
 *  - **Nothing to say means nothing sent.** An empty digest is not a notification.
 */

import { and, desc, eq, inArray, isNull } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { tables, type Db } from '@world-harness/events';

import { buildDigest } from './digest.js';
import { isQuietHour, localDate, hourInTimezone } from './schedule.js';
import type { Digest, StoredNewsItem } from './types.js';

/**
 * Upper bound on a single digest.
 *
 * The selection is "everything not yet notified", with no age cut-off: a digest postponed by quiet
 * hours (or an outage) must not silently lose items that fell out of a fixed window. The cap keeps
 * a first run against a long historical feed from producing an unbounded page.
 */
const MAX_ITEMS_PER_DIGEST = 500;

export interface DeliveryResult {
  readonly delivered: boolean;
  readonly reason?: 'quiet_hours' | 'empty' | 'already_delivered' | 'no_sources';
  readonly digest?: Digest;
}

export async function deliverDigest(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly timezone: string;
    readonly nowMs: number;
    readonly quietHours?: { readonly startHour: number; readonly endHour: number } | null;
  },
): Promise<DeliveryResult> {
  const hour = hourInTimezone(input.nowMs, input.timezone);
  if (isQuietHour(input.quietHours ?? null, hour)) {
    return { delivered: false, reason: 'quiet_hours' };
  }

  const digestDate = localDate(input.nowMs, input.timezone);

  const existing = await db
    .select()
    .from(tables.newsDigests)
    .where(
      and(
        eq(tables.newsDigests.tenantId, input.tenantId),
        eq(tables.newsDigests.digestDate, digestDate),
        eq(tables.newsDigests.timezone, input.timezone),
      ),
    );

  if (existing.length > 0 && existing[0] !== undefined) {
    return { delivered: false, reason: 'already_delivered', digest: digestFromRow(existing[0]) };
  }

  const sources = await db
    .select({ id: tables.newsSources.id, name: tables.newsSources.name })
    .from(tables.newsSources)
    .where(eq(tables.newsSources.tenantId, input.tenantId));

  if (sources.length === 0) return { delivered: false, reason: 'no_sources' };
  const names = new Map(sources.map((source) => [source.id, source.name]));

  const rows = await db
    .select()
    .from(tables.newsItems)
    .where(and(eq(tables.newsItems.tenantId, input.tenantId), isNull(tables.newsItems.notifiedAt)))
    .orderBy(desc(tables.newsItems.publishedAt))
    .limit(MAX_ITEMS_PER_DIGEST);

  const items: StoredNewsItem[] = rows.map((row) => ({
    id: row.id,
    source_id: row.sourceId,
    source_name: names.get(row.sourceId) ?? 'unknown source',
    url: row.url,
    title: row.title,
    excerpt: row.excerpt,
    author: row.author,
    published_at: row.publishedAt.toISOString(),
    topics: Array.isArray(row.topics) ? (row.topics as string[]) : [],
    dedupe_key: row.dedupeKey,
    is_opinion: row.isOpinion,
  }));

  const digest = buildDigest({ items, digestDate, timezone: input.timezone });
  if (digest.item_ids.length === 0) return { delivered: false, reason: 'empty' };

  await db.transaction(async (tx) => {
    await tx.insert(tables.newsDigests).values({
      id: newId(),
      tenantId: input.tenantId,
      digestDate,
      timezone: input.timezone,
      facts: [...digest.facts],
      opinions: [...digest.opinions],
      itemIds: [...digest.item_ids],
    });

    await tx
      .update(tables.newsItems)
      .set({ notifiedAt: new Date(input.nowMs) })
      .where(
        and(
          eq(tables.newsItems.tenantId, input.tenantId),
          inArray(tables.newsItems.id, [...digest.item_ids]),
        ),
      );
  });

  return { delivered: true, digest };
}

function digestFromRow(row: typeof tables.newsDigests.$inferSelect): Digest {
  return {
    digest_date: row.digestDate,
    timezone: row.timezone,
    facts: row.facts as Digest['facts'],
    opinions: row.opinions as Digest['opinions'],
    item_ids: row.itemIds as string[],
  };
}

/** The most recent digests, for the news panel. */
export async function listDigests(db: Db, tenantId: string, limit = 7): Promise<readonly Digest[]> {
  const rows = await db
    .select()
    .from(tables.newsDigests)
    .where(eq(tables.newsDigests.tenantId, tenantId))
    .orderBy(desc(tables.newsDigests.digestDate))
    .limit(limit);
  return rows.map(digestFromRow);
}
