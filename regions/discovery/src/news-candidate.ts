/**
 * News → discovery candidates (§22.4, §49.14).
 *
 * A news item can *raise* a candidate ("this project was announced"), but the spec forbids using
 * coverage as a quality signal. This module encodes that as a type: the output is a Candidate, not
 * a Proposal, and it carries no score. Scoring only happens once repository evidence has been
 * collected.
 *
 * The input is a small structural view rather than the news package's type, so the two regions do
 * not import each other — one passes data to the other, not code.
 */

export interface NewsLikeItem {
  readonly id: string;
  readonly source_name: string;
  readonly url: string;
  readonly title: string;
  readonly excerpt: string | null;
  readonly published_at: string;
}

export interface DiscoveryCandidate {
  readonly origin: 'news';
  readonly news_item_id: string;
  readonly source: string;
  readonly url: string;
  readonly title: string;
  readonly published_at: string;
  /** True because nothing has been checked yet; a candidate is never pre-scored. */
  readonly needs_repository_evidence: true;
}

const OPEN_SOURCE_HINT = /open[- ]source|github|gitlab|repository|repo\b|licen[cs]e/i;

export function candidatesFromNews(items: readonly NewsLikeItem[]): readonly DiscoveryCandidate[] {
  const out: DiscoveryCandidate[] = [];
  for (const item of items) {
    if (!OPEN_SOURCE_HINT.test(`${item.title} ${item.excerpt ?? ''}`)) continue;
    out.push({
      origin: 'news',
      news_item_id: item.id,
      source: item.source_name,
      url: item.url,
      title: item.title,
      published_at: item.published_at,
      needs_repository_evidence: true,
    });
  }
  return out;
}

/** A candidate may not be promoted by citing the article that raised it. */
export function assertRepositoryEvidence(citations: readonly string[]): void {
  if (citations.length === 0) {
    throw new Error('a proposal needs at least one repository citation');
  }
  const articleLike = citations.filter(
    (citation) =>
      !/^https:\/\/(github|gitlab|codeberg|gitee)\.com\//i.test(citation) &&
      !/^(commit|tag|license|issue):/i.test(citation),
  );
  if (articleLike.length === citations.length) {
    throw new Error('no repository citation: news coverage alone cannot support a proposal');
  }
}
