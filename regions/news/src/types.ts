/**
 * News region contracts (§22.4).
 *
 * A connector only reads. Everything that decides *what the user sees* — dedupe, digest, quiet
 * hours — is a pure function over these shapes, so it can be tested without a source or a clock.
 */

/** One item as the source describes it, before canonicalisation. */
export interface RawNewsItem {
  readonly url: string;
  readonly title: string;
  readonly body: string;
  readonly publishedAt: string;
  readonly author?: string;
  readonly isOpinion?: boolean;
  readonly topics?: readonly string[];
}

export interface FetchPageResult {
  readonly items: readonly RawNewsItem[];
  /** Cursor for the next fetch — the source's own position marker, opaque to us. */
  readonly nextCursor: string | null;
  /** Present when the source answered "nothing new" (304 / empty feed). */
  readonly notModified?: boolean;
}

export interface NewsConnector {
  readonly kind: string;
  fetchPage(input: {
    sourceUrl: string;
    cursor: string | null;
    nowMs: number;
  }): Promise<FetchPageResult>;
}

/** A stored item as the digest reads it. */
export interface StoredNewsItem {
  readonly id: string;
  readonly source_id: string;
  readonly source_name: string;
  readonly url: string;
  readonly title: string;
  readonly excerpt: string | null;
  readonly author: string | null;
  readonly published_at: string;
  readonly topics: readonly string[];
  readonly dedupe_key: string;
  readonly is_opinion: boolean;
}

export interface DigestEntry {
  readonly title: string;
  readonly url: string;
  readonly source: string;
  readonly published_at: string;
  /** Every source that carried this story; one entry per story, not per source. */
  readonly also_reported_by: readonly string[];
  readonly topics: readonly string[];
}

export interface Digest {
  readonly digest_date: string;
  readonly timezone: string;
  readonly facts: readonly DigestEntry[];
  readonly opinions: readonly DigestEntry[];
  readonly item_ids: readonly string[];
}
