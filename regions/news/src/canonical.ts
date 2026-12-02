/**
 * Normalisation and de-duplication for news items (WH-SPEC-001 §22.4).
 *
 * The rule the spec cares about: *collapse the same thing, keep the different reports.*
 *
 *  - the same story fetched twice from the same source is one row (keyed by canonical URL);
 *  - the same story reported by two sources is two rows sharing one `dedupeKey`, so the digest can
 *    say "reported by three sources" instead of showing it three times;
 *  - identical body text under different URLs (syndication) collapses by content hash, but the
 *    second source is still recorded as a source of the same key rather than discarded silently.
 *
 * Canonicalisation is deliberately conservative: it removes fragments and known tracking
 * parameters, lowercases the host, and drops a default port. It does NOT try to guess article
 * identity from paths — that is how a canonicaliser silently merges two different stories.
 */

import { createHash } from 'node:crypto';

/** Query parameters that never change which article is being read. */
const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'gclid',
  'fbclid',
  'mc_cid',
  'mc_eid',
  'ref',
  'referrer',
  'spm',
  'from',
  'share_token',
]);

export function canonicalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('news item url is not a valid absolute URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('news item url must be http(s)');
  }

  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  if (
    (url.protocol === 'http:' && url.port === '80') ||
    (url.protocol === 'https:' && url.port === '443')
  ) {
    url.port = '';
  }

  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  // Stable parameter order, so two spellings of the same query hash the same.
  url.searchParams.sort();

  // A trailing slash on the path is the same resource; a different path is not.
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
    url.pathname = url.pathname.slice(0, -1);
  }

  return url.toString();
}

/** Hash of the readable body, whitespace-normalised. Used to catch syndicated copies. */
export function contentHashOf(body: string): string {
  const normalised = body.replace(/\s+/g, ' ').trim().toLowerCase();
  return `sha256:${createHash('sha256').update(normalised).digest('hex')}`;
}

/**
 * The grouping key for a story.
 *
 * Content first: two sources carrying the same text are the same story even under different URLs.
 * Otherwise the canonical URL, which groups a re-fetch of the same article.
 */
export function dedupeKeyFor(input: { canonicalUrl: string; contentHash: string }): string {
  return input.contentHash.length > 0 ? input.contentHash : input.canonicalUrl;
}

/** Normalised token set used for a soft "similar but not identical" hint in the digest. */
export function headlineTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length > 2),
  );
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}
