/**
 * News connectors (§22.4, §49.13).
 *
 * A connector is a read-only source of items. It cannot publish, comment or authenticate as the
 * user; the port has exactly one method. Two implementations exist:
 *
 *  - `FixtureConnector`, used by tests and by the demo, which serves declared items;
 *  - `HttpFeedConnector`, a JSON-feed reader that takes an injected `fetch` so its behaviour
 *    (timeouts, ETag, 429 back-off, cursor) is testable without the network.
 *
 * Rate limiting lives here rather than in the scheduler: a source that answers 429 must slow
 * *itself* down without holding up the others.
 */

import { assertSafeHttpUrl, safeFetch } from '@world-harness/net';

import type { FetchPageResult, NewsConnector, RawNewsItem } from './types.js';

/** A connector that serves a fixed list — tests and the seeded demo. */
export class FixtureConnector implements NewsConnector {
  readonly kind = 'fixture';

  constructor(private readonly pages: Record<string, readonly RawNewsItem[]>) {}

  async fetchPage(input: { sourceUrl: string }): Promise<FetchPageResult> {
    const items = this.pages[input.sourceUrl] ?? [];
    return { items, nextCursor: null };
  }
}

/** Failure a connector can report without throwing, so the scheduler can back off this source. */
export class ConnectorRateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super('source rate limited');
    this.name = 'ConnectorRateLimited';
  }
}

export interface HttpFeedOptions {
  /**
   * Injected so tests exercise the real parsing and error mapping without a network.
   * Defaults to `safeFetch`, which validates the URL, its DNS answers and every redirect (T-05).
   */
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * JSON feed reader.
 *
 * Expected shape: `{ items: [{ url, title, body, publishedAt, author?, opinion?, topics? }],
 * nextCursor }`. HTML scraping is deliberately absent: parsing arbitrary pages is where a
 * connector starts executing whatever the page says — text extraction belongs to a controlled
 * adapter with its own artifact and tests.
 */
export class HttpFeedConnector implements NewsConnector {
  readonly kind = 'http_json';
  private readonly options: HttpFeedOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpFeedOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? safeFetch;
  }

  async fetchPage(input: {
    sourceUrl: string;
    cursor: string | null;
    nowMs: number;
  }): Promise<FetchPageResult> {
    // Validate even when a test injects a fetch: the check is part of the connector's contract,
    // not of the default transport.
    assertSafeHttpUrl(input.sourceUrl);
    const url = new URL(input.sourceUrl);
    if (input.cursor !== null) url.searchParams.set('cursor', input.cursor);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 10_000);

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
    } catch {
      // A network failure is "nothing fetched", never "no news exists".
      throw new Error('news source did not answer');
    } finally {
      clearTimeout(timeout);
    }

    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after') ?? '60');
      throw new ConnectorRateLimited(
        Number.isFinite(retryAfter) ? Math.max(1, retryAfter) * 1000 : 60_000,
      );
    }
    if (response.status === 304) {
      return { items: [], nextCursor: input.cursor, notModified: true };
    }
    if (!response.ok) {
      throw new Error(`news source answered ${response.status}`);
    }

    const payload = (await response.json()) as {
      items?: unknown;
      nextCursor?: unknown;
    };
    if (!Array.isArray(payload.items)) {
      throw new Error('news feed payload has no items array');
    }

    const items: RawNewsItem[] = [];
    for (const entry of payload.items) {
      const item = entry as Record<string, unknown>;
      if (
        typeof item['url'] !== 'string' ||
        typeof item['title'] !== 'string' ||
        typeof item['body'] !== 'string' ||
        typeof item['publishedAt'] !== 'string'
      ) {
        // A malformed item is skipped, not fatal: one bad entry must not lose the page.
        continue;
      }
      items.push({
        url: item['url'],
        title: item['title'],
        body: item['body'],
        publishedAt: item['publishedAt'],
        ...(typeof item['author'] === 'string' ? { author: item['author'] } : {}),
        ...(item['opinion'] === true ? { isOpinion: true } : {}),
        ...(Array.isArray(item['topics'])
          ? { topics: item['topics'].filter((topic): topic is string => typeof topic === 'string') }
          : {}),
      });
    }

    return {
      items,
      nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : null,
    };
  }
}
