/**
 * Public surface of the news region (§22.4, §49.13).
 *
 * The connector is a read-only port: nothing here can publish, comment or act on a source. The
 * digest is deterministic — model-written summaries are a later wiring step, and until then the
 * region produces a traceable list rather than pretending to summarise.
 */

export {
  canonicalizeUrl,
  contentHashOf,
  dedupeKeyFor,
  headlineTokens,
  jaccard,
} from './canonical.js';
export {
  ConnectorRateLimited,
  FixtureConnector,
  HttpFeedConnector,
  type HttpFeedOptions,
} from './connector.js';
export { buildDigest } from './digest.js';
export { deliverDigest, listDigests, type DeliveryResult } from './digest-store.js';
export {
  addSource,
  ingestSource,
  listSources,
  runNewsCycle,
  toSourceRow,
  type CycleReport,
  type IngestReport,
  type NewsSourceRow,
} from './ingest.js';
export {
  backoffAfterRateLimit,
  hourInTimezone,
  isDue,
  isQuietHour,
  localDate,
  nextCursorAfterFetch,
  type QuietHours,
} from './schedule.js';
export type {
  Digest,
  DigestEntry,
  FetchPageResult,
  NewsConnector,
  RawNewsItem,
  StoredNewsItem,
} from './types.js';
