/**
 * Demo news source (development only, §22.4).
 *
 * The news region needs a connector to exist; a real one fetches a public feed over the network,
 * which this build does not ship enabled. So the demo serves a handful of **synthetic** items and
 * says so in the source name. Nothing here may be mistaken for real reporting: the titles are about
 * the harness itself, the URLs point at `example.invalid`, and the source is named "Demo Wire
 * (synthetic)".
 *
 * It is registered only when `NODE_ENV !== 'production'` (the routes that use it are).
 */

import type { NewsConnector, RawNewsItem } from '@world-harness/region-news';

export const DEMO_NEWS_URL = 'https://example.invalid/demo-wire/feed.json';
export const DEMO_NEWS_NAME = 'Demo Wire (synthetic)';

const ITEMS: readonly RawNewsItem[] = [
  {
    url: 'https://example.invalid/demo-wire/2026-12-02/world-harness-stage-9',
    title: 'World Harness adds news, discovery and review regions',
    body: 'The harness gained a news region with source-level traceability, a discovery region that scores public projects with citations, and a review region that turns user feedback into approved, canaried proposals. This is a synthetic item for the demo feed.',
    publishedAt: '2026-12-02T01:00:00.000Z',
    topics: ['release'],
  },
  {
    url: 'https://example.invalid/demo-wire/2026-12-02/secret-vault-one-shot-grants',
    title: 'Secret grants are now one-shot by default',
    body: 'A secret grant binds task, capability, target service and a use count. The default is a single use, and consumption is serialised so two concurrent calls cannot both spend it. Synthetic item.',
    publishedAt: '2026-12-02T02:00:00.000Z',
    topics: ['security'],
  },
  {
    url: 'https://example.invalid/demo-wire/2026-12-02/open-source-repository-audit-cli',
    title: 'A maintainer published an open-source CLI for repository audits',
    body: 'The tool reads public repository metadata and reports license, release and dependency signals. The source is on GitHub and the license is Apache-2.0. Synthetic item used to exercise the discovery region; it is not a recommendation.',
    publishedAt: '2026-12-02T02:30:00.000Z',
    topics: ['projects'],
  },
  {
    url: 'https://example.invalid/demo-wire/2026-12-02/opinion-why-approval-binding-matters',
    title: 'Opinion: approval binding is the real safety feature',
    body: 'Commentary. A confirmation dialog that is not bound to the exact parameters being executed is theatre; the hash is what makes the approval mean something. Synthetic item.',
    publishedAt: '2026-12-02T03:00:00.000Z',
    isOpinion: true,
    topics: ['opinion'],
  },
];

/**
 * The demo connector.
 *
 * It returns the same three items every time on purpose: the second cycle must insert nothing, which
 * is exactly the dedupe behaviour the news gate checks.
 */
export function createDemoConnector(): NewsConnector {
  return {
    kind: 'demo',
    async fetchPage() {
      return { items: ITEMS, nextCursor: null };
    },
  };
}
