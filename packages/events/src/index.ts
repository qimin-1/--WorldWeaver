/**
 * Public surface of @world-harness/events.
 *
 * The fact layer: schema, event store, outbox, transactions. Consumers read events; only
 * `EventStore` writes them.
 */

export { createDb, createTx, schema, type Db, type Tx } from './db.js';

export {
  EventStore,
  canonicalJson,
  hashEvent,
  topicFor,
  verifyChain,
  assertAppendable,
  type AppendEventInput,
  type AppendResult,
  type StreamEvent,
} from './event-store.js';

export {
  publishBatch,
  consumeOnce,
  advanceOffset,
  type EventSink,
  type PublishOptions,
  type PublishReport,
} from './outbox.js';

export { withTransaction, type TransactionBody } from './transaction.js';

export {
  listArchiveEvents,
  getArchiveEvent,
  countArchiveEvents,
  type ArchiveQuery,
  type ArchiveEventView,
  type ArchiveCounts,
} from './archive.js';

export { cleanTenant } from './test-cleanup.js';

export * as tables from './schema.js';
