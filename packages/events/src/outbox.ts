/**
 * Transactional outbox publisher and consumer dedupe (WH-SPEC-001 §7.3, §40.5).
 *
 * The contract this module implements:
 *
 *  - Delivery is **at least once**. A publisher that crashes after sending but before
 *    marking `published_at` will send again. That is correct and allowed; the invariant
 *    the system actually promises is "messages may repeat, business effects do not".
 *  - Consumers dedupe by `event_id` in `consumed_events`, and the dedupe row is written
 *    **inside the same transaction as the effect** (see `consumeOnce`). If the effect
 *    rolls back, the dedupe row rolls back with it — so a retry re-runs both.
 *  - A poison event must not block the whole world. After `maxAttempts` the row stops
 *    being drained and stays visible; the rest of the stream continues (§47.7).
 *  - Publishing never invents state: it copies the envelope frozen at commit time, so a
 *    later schema change cannot rewrite history.
 *
 * SQL safety: all statements come from Drizzle's typed builder. No SQL text is assembled
 * here, and no runtime value is concatenated into a statement.
 */

import { and, asc, eq, isNull, lte } from 'drizzle-orm';

import { ProtocolError, type EventEnvelope } from '@world-harness/protocol';

import type { Db, Tx } from './db.js';
import { consumedEvents, consumerOffsets, outbox } from './schema.js';

/** A sink for published envelopes: the realtime bus, a log, a test spy. */
export interface EventSink {
  /**
   * Deliver one envelope. Throwing means "not delivered"; the publisher retries later.
   * Implementations must tolerate duplicates: a repeat delivery is expected.
   */
  deliver(topic: string, envelope: EventEnvelope): Promise<void>;
}

export interface PublishOptions {
  readonly batchSize?: number;
  readonly maxAttempts?: number;
  /** Retry delay grows with the attempt count so a broken sink does not spin. */
  readonly baseBackoffMs?: number;
  /**
   * Drain only one tenant's rows.
   *
   * Optional because a single-operator deployment drains everything; tests (and any future
   * per-tenant worker) scope it so one tenant's backlog cannot be observed by another.
   */
  readonly tenantId?: string;
}

export interface PublishReport {
  readonly delivered: number;
  readonly failed: number;
  /** Rows that exceeded `maxAttempts` and are now dead-lettered (left unpublished). */
  readonly poisoned: number;
}

const DEFAULTS = { batchSize: 100, maxAttempts: 8, baseBackoffMs: 1000 } as const;

/**
 * Drain one batch of pending outbox rows to `sink`.
 *
 * Rows are processed in commit order. One failure does not abort the batch: the failed
 * row gets an incremented attempt count and a backoff, and the loop continues so a single
 * bad event cannot stall every consumer (§47.7).
 */
export async function publishBatch(
  db: Db,
  sink: EventSink,
  options: PublishOptions = {},
): Promise<PublishReport> {
  const batchSize = options.batchSize ?? DEFAULTS.batchSize;
  const maxAttempts = options.maxAttempts ?? DEFAULTS.maxAttempts;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULTS.baseBackoffMs;

  const pending = await db
    .select({
      id: outbox.id,
      tenantId: outbox.tenantId,
      eventId: outbox.eventId,
      topic: outbox.topic,
      payload: outbox.payload,
      attempts: outbox.attempts,
    })
    .from(outbox)
    .where(
      options.tenantId === undefined
        ? and(isNull(outbox.publishedAt), lte(outbox.availableAt, new Date()))
        : and(
            isNull(outbox.publishedAt),
            lte(outbox.availableAt, new Date()),
            eq(outbox.tenantId, options.tenantId),
          ),
    )
    .orderBy(asc(outbox.createdAt))
    .limit(batchSize);

  let delivered = 0;
  let failed = 0;
  let poisoned = 0;

  for (const row of pending) {
    if (row.attempts >= maxAttempts) {
      // Dead-lettered: left unpublished so the gap stays visible and auditable, rather
      // than silently dropping a fact (§7.3 buffer-overflow rule).
      poisoned += 1;
      continue;
    }

    try {
      await sink.deliver(row.topic, row.payload as unknown as EventEnvelope);
      await db
        .update(outbox)
        .set({ publishedAt: new Date(), attempts: row.attempts + 1, lastError: null })
        .where(eq(outbox.id, row.id));
      delivered += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const backoffMs = baseBackoffMs * 2 ** Math.min(row.attempts, 6);
      await db
        .update(outbox)
        .set({
          attempts: row.attempts + 1,
          lastError: message.slice(0, 500),
          availableAt: new Date(Date.now() + backoffMs),
        })
        .where(eq(outbox.id, row.id));
      failed += 1;
    }
  }

  return { delivered, failed, poisoned };
}

/**
 * Run `effect` exactly once per `(consumer, eventId)`.
 *
 * The dedupe insert and the effect share one transaction, which is what makes
 * "at-least-once delivery" safe: if the effect throws, the dedupe row disappears with it
 * and the message is retried. Previously-processed messages short-circuit without running
 * the effect at all.
 */
export async function consumeOnce<T>(
  tx: Tx,
  consumerName: string,
  tenantId: string,
  eventId: string,
  effect: () => Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false }> {
  const existing = await tx
    .select({ eventId: consumedEvents.eventId })
    .from(consumedEvents)
    .where(
      and(
        eq(consumedEvents.tenantId, tenantId),
        eq(consumedEvents.consumerName, consumerName),
        eq(consumedEvents.eventId, eventId),
      ),
    )
    .limit(1);

  if (existing.length > 0) return { ran: false };

  const result = await effect();

  await tx.insert(consumedEvents).values({
    tenantId,
    consumerName,
    eventId,
    consumedAt: new Date(),
  });

  return { ran: true, result };
}

/**
 * Advance a consumer's position for one aggregate.
 *
 * Gaps are refused: if `sequence` is not exactly `lastSequence + 1`, the caller must
 * re-fetch the missing events instead of skipping ahead, otherwise the projection would
 * silently reflect a world that never existed (§7.5).
 */
export async function advanceOffset(
  tx: Tx,
  tenantId: string,
  consumerName: string,
  aggregateType: string,
  aggregateId: string,
  sequence: number,
): Promise<void> {
  const existing = await tx
    .select({ lastSequence: consumerOffsets.lastSequence })
    .from(consumerOffsets)
    .where(
      and(
        eq(consumerOffsets.tenantId, tenantId),
        eq(consumerOffsets.consumerName, consumerName),
        eq(consumerOffsets.aggregateType, aggregateType),
        eq(consumerOffsets.aggregateId, aggregateId),
      ),
    )
    .for('update');

  const current = existing[0] === undefined ? 0 : Number(existing[0].lastSequence);

  if (sequence !== current + 1) {
    throw new ProtocolError(
      'PROJECTION_BEHIND',
      `sequence gap for ${aggregateType}:${aggregateId}: expected ${current + 1}, got ${sequence}`,
      { details: { consumer: consumerName, expected: current + 1, received: sequence } },
    );
  }

  await tx
    .insert(consumerOffsets)
    .values({
      tenantId,
      consumerName,
      aggregateType,
      aggregateId,
      lastSequence: sequence,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        consumerOffsets.tenantId,
        consumerOffsets.consumerName,
        consumerOffsets.aggregateType,
        consumerOffsets.aggregateId,
      ],
      set: { lastSequence: sequence, updatedAt: new Date() },
    });
}
