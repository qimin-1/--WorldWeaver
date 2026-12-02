/**
 * Digests (§22.4, §49.13).
 *
 * The gate that matters: **every digest entry can be traced back to its source**, and a story
 * reported by three outlets appears once with three source names — not three times, and not once
 * with the others dropped.
 *
 * Facts and opinions are separated by the *source's* declaration (`is_opinion`), never by a
 * guess about tone. An entry that cannot name a URL is not included at all: a digest line without
 * a source is a rumour with formatting.
 */

import type { Digest, DigestEntry, StoredNewsItem } from './types.js';

export function buildDigest(input: {
  readonly items: readonly StoredNewsItem[];
  readonly digestDate: string;
  readonly timezone: string;
}): Digest {
  const byStory = new Map<string, StoredNewsItem[]>();
  for (const item of input.items) {
    if (item.url.trim().length === 0) continue; // an entry without a source is not news
    const group = byStory.get(item.dedupe_key) ?? [];
    group.push(item);
    byStory.set(item.dedupe_key, group);
  }

  const facts: DigestEntry[] = [];
  const opinions: DigestEntry[] = [];
  const itemIds: string[] = [];

  for (const group of byStory.values()) {
    // Earliest publication is the story's time; the first source alphabetically is the primary,
    // so the leading link does not change just because a slower source answered this time.
    const sorted = [...group].sort((a, b) => a.published_at.localeCompare(b.published_at));
    const primary = [...sorted].sort((a, b) => a.source_name.localeCompare(b.source_name))[0]!;
    const alsoReportedBy = [...new Set(sorted.map((item) => item.source_name))]
      .filter((name) => name !== primary.source_name)
      .sort();

    const entry: DigestEntry = {
      title: primary.title,
      url: primary.url,
      source: primary.source_name,
      published_at: primary.published_at,
      also_reported_by: alsoReportedBy,
      topics: [...new Set(sorted.flatMap((item) => item.topics))].sort(),
    };

    // An opinion stays an opinion even if a news source also carried it: the label belongs to the
    // item that was written as analysis, and dropping it would launder commentary into fact.
    const isOpinion = sorted.some((item) => item.is_opinion);
    if (isOpinion) opinions.push(entry);
    else facts.push(entry);

    itemIds.push(...sorted.map((item) => item.id));
  }

  facts.sort((a, b) => b.published_at.localeCompare(a.published_at));
  opinions.sort((a, b) => b.published_at.localeCompare(a.published_at));

  return {
    digest_date: input.digestDate,
    timezone: input.timezone,
    facts,
    opinions,
    item_ids: [...new Set(itemIds)],
  };
}
