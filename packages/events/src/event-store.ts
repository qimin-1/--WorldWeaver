/**
 * The event store (WH-SPEC-001 §7, §40.5).
 *
 * This is the single place where facts become durable. Everything else in the system —
 * projections, audit, replay, the world map — is derived from what lands here, so the
 * invariants are enforced in one file rather than scattered across callers:
 *
 *  1. **Business state and its events commit together.** Callers pass a transaction body;
 *     the store writes rows, events and outbox entries inside it. A crash after commit
 *     still publishes (the outbox row is there); a crash before commit leaves nothing.
 *     §7.3, §40.5.
 *  2. **Aggregate sequences are gap-free and assigned here.** Taken under a row lock on
 *     the aggregate's stream, so two concurrent writers cannot both get sequence 5. A
 *     consumer that sees a gap can therefore trust it means "not yet visible", not
 *     "skipped" (§7.5).
 *  3. **A hash chain makes tampering detectable.** Each event carries the previous hash
 *     for its aggregate (§23.8). This is tamper-EVIDENT, not tamper-proof — it cannot
 *     stop someone with database write access, and the spec is explicit about that.
 *  4. **Nothing sensitive is special-cased here.** Redaction happens before the event is
 *     handed over; this module only records the sensitivity level it is told (§43.8).
 *
 * What this module deliberately does NOT do: decide whether an event is allowed. That is
 * the policy layer's job (§4.2). By the time an event reaches here it is a fact.
 *
 * SQL safety: every statement is produced by Drizzle's typed builder, which emits
 * placeholders and passes values separately. This module never builds SQL text.
 */

import { createHash } from 'node:crypto';

import { and, desc, eq, sql } from 'drizzle-orm';

import {
  EVENT_SPEC_VERSION,
  ProtocolError,
  type EventEnvelope,
  type EventSource,
  type EventSubject,
  type Sensitivity,
} from '@world-harness/protocol';

import type { Tx } from './db.js';
import { aggregateStreams, events, outbox } from './schema.js';

/** The minimum a caller must supply; the store fills in the rest. */
export interface AppendEventInput<TData = unknown> {
  readonly tenant_id: string;
  readonly event_type: string;
  readonly event_version?: number;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly source: EventSource;
  readonly subject: EventSubject;
  readonly data: TData;
  readonly sensitivity?: Sensitivity;
  readonly principal_id?: string | undefined;
  readonly agent_instance_id?: string | undefined;
  readonly region_id?: string | undefined;
  readonly presence_session_id?: string | undefined;
  readonly task_id?: string | undefined;
  readonly attempt_id?: string | undefined;
  readonly trace_id?: string | undefined;
  readonly correlation_id?: string | undefined;
  readonly causation_id?: string | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface AppendResult {
  readonly envelope: EventEnvelope;
  readonly sequence: number;
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/**
 * Canonical JSON: sorted keys, no whitespace. The hash must be reproducible from the
 * stored row alone, so it cannot depend on object key insertion order.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    );
  return `{${entries.join(',')}}`;
}

/** Hash of an event's immutable content, chained to the aggregate's previous hash. */
export function hashEvent(envelope: EventEnvelope, previousHash: string | null): string {
  const payload = canonicalJson({
    spec_version: envelope.spec_version,
    event_id: envelope.event_id,
    event_type: envelope.event_type,
    event_version: envelope.event_version,
    tenant_id: envelope.tenant_id,
    occurred_at: envelope.occurred_at,
    received_at: envelope.received_at,
    source: envelope.source,
    subject: envelope.subject,
    principal_id: envelope.principal_id ?? null,
    agent_instance_id: envelope.agent_instance_id ?? null,
    region_id: envelope.region_id ?? null,
    presence_session_id: envelope.presence_session_id ?? null,
    task_id: envelope.task_id ?? null,
    attempt_id: envelope.attempt_id ?? null,
    trace_id: envelope.trace_id ?? null,
    correlation_id: envelope.correlation_id ?? null,
    causation_id: envelope.causation_id ?? null,
    idempotency_key: envelope.idempotency_key ?? null,
    sensitivity: envelope.sensitivity,
    data: envelope.data,
  });
  return `sha256:${createHash('sha256')
    .update(previousHash ?? '')
    .update(payload)
    .digest('hex')}`;
}

/** Topic name for outbox routing: the aggregate type keeps consumers independent. */
export function topicFor(subject: EventSubject): string {
  return `wh.${subject.kind}`;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Durable append-only event store bound to a transaction.
 *
 * Construct one per unit of work; it must not outlive its transaction.
 */
export class EventStore {
  constructor(private readonly tx: Tx) {}

  /**
   * Append one event inside the caller's transaction.
   *
   * Sequence assignment and the previous hash are read under a row lock so concurrent
   * appends to the same aggregate serialise instead of racing (§7.5).
   */
  async append<TData>(input: AppendEventInput<TData>, eventId: string): Promise<AppendResult> {
    assertAppendable(input);

    const { lastSequence, previousHash } = await this.lockStream(
      input.tenant_id,
      input.subject.kind,
      input.subject.id,
    );
    const sequence = lastSequence + 1;

    // Build the envelope BEFORE hashing so the hash covers exactly what is stored.
    const envelope: EventEnvelope<TData> = {
      spec_version: EVENT_SPEC_VERSION,
      event_id: eventId,
      event_type: input.event_type,
      event_version: input.event_version ?? 1,
      tenant_id: input.tenant_id,
      occurred_at: input.occurred_at,
      received_at: input.received_at,
      source: input.source,
      subject: input.subject,
      ...(input.principal_id === undefined ? {} : { principal_id: input.principal_id }),
      ...(input.agent_instance_id === undefined
        ? {}
        : { agent_instance_id: input.agent_instance_id }),
      ...(input.region_id === undefined ? {} : { region_id: input.region_id }),
      ...(input.presence_session_id === undefined
        ? {}
        : { presence_session_id: input.presence_session_id }),
      ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
      ...(input.attempt_id === undefined ? {} : { attempt_id: input.attempt_id }),
      ...(input.trace_id === undefined ? {} : { trace_id: input.trace_id }),
      ...(input.correlation_id === undefined ? {} : { correlation_id: input.correlation_id }),
      ...(input.causation_id === undefined ? {} : { causation_id: input.causation_id }),
      ...(input.idempotency_key === undefined ? {} : { idempotency_key: input.idempotency_key }),
      sensitivity: input.sensitivity ?? 'internal',
      data: input.data,
      integrity: { previous_hash: previousHash ?? '', hash: '' },
      sequence,
    };

    const hash = hashEvent(envelope, previousHash);
    const sealed: EventEnvelope<TData> = {
      ...envelope,
      integrity: { previous_hash: previousHash ?? '', hash },
    };

    await this.tx.insert(events).values({
      eventId: sealed.event_id,
      tenantId: sealed.tenant_id,
      eventType: sealed.event_type,
      eventVersion: sealed.event_version,
      specVersion: sealed.spec_version,
      aggregateType: input.subject.kind,
      aggregateId: input.subject.id,
      sequence,
      occurredAt: new Date(sealed.occurred_at),
      receivedAt: new Date(sealed.received_at),
      recordedAt: new Date(),
      sourceKind: sealed.source.kind,
      sourceId: sealed.source.id,
      nodeId: sealed.source.node_id ?? null,
      subjectKind: sealed.subject.kind,
      subjectId: sealed.subject.id,
      principalId: sealed.principal_id ?? null,
      agentInstanceId: sealed.agent_instance_id ?? null,
      regionId: sealed.region_id ?? null,
      presenceSessionId: sealed.presence_session_id ?? null,
      taskId: sealed.task_id ?? null,
      attemptId: sealed.attempt_id ?? null,
      traceId: sealed.trace_id ?? null,
      correlationId: sealed.correlation_id ?? null,
      causationId: sealed.causation_id ?? null,
      idempotencyKey: sealed.idempotency_key ?? null,
      sensitivity: sealed.sensitivity,
      data: sealed.data as Record<string, unknown>,
      previousHash,
      hash,
    });

    // Outbox row in the SAME transaction (§40.5): a crash after commit still publishes.
    await this.tx.insert(outbox).values({
      id: `obx-${sealed.event_id}`,
      tenantId: sealed.tenant_id,
      eventId: sealed.event_id,
      topic: topicFor(input.subject),
      payload: sealed as unknown as Record<string, unknown>,
      availableAt: new Date(),
      createdAt: new Date(),
    });

    await this.advanceStream(
      sealed.tenant_id,
      input.subject.kind,
      input.subject.id,
      sequence,
      hash,
    );

    return { envelope: sealed, sequence };
  }

  /**
   * Read (and lock) an aggregate's current position.
   *
   * The lock is on the aggregate's row in `aggregate_streams`; a missing row normally means the
   * aggregate has no events yet. But events can also reach `events` without this store — a seed
   * writing a timeline, an import — and then the events themselves are the record. Taking the
   * last of them as the head is what lets the store continue such a stream instead of colliding
   * with its first sequence.
   */
  private async lockStream(
    tenantId: string,
    aggregateType: string,
    aggregateId: string,
  ): Promise<{ lastSequence: number; previousHash: string | null }> {
    const rows = await this.tx
      .select({ lastSequence: aggregateStreams.lastSequence, lastHash: aggregateStreams.lastHash })
      .from(aggregateStreams)
      .where(
        and(
          eq(aggregateStreams.tenantId, tenantId),
          eq(aggregateStreams.aggregateType, aggregateType),
          eq(aggregateStreams.aggregateId, aggregateId),
        ),
      )
      .for('update');

    const row = rows[0];
    if (row !== undefined) {
      return { lastSequence: Number(row.lastSequence), previousHash: row.lastHash };
    }

    const written = await this.tx
      .select({ sequence: events.sequence, hash: events.hash })
      .from(events)
      .where(
        and(
          eq(events.aggregateType, aggregateType),
          eq(events.aggregateId, aggregateId),
          eq(events.tenantId, tenantId),
        ),
      )
      .orderBy(desc(events.sequence))
      .limit(1);
    const last = written[0];
    if (last === undefined) return { lastSequence: 0, previousHash: null };
    return { lastSequence: Number(last.sequence), previousHash: last.hash };
  }

  private async advanceStream(
    tenantId: string,
    aggregateType: string,
    aggregateId: string,
    sequence: number,
    hash: string,
  ): Promise<void> {
    await this.tx
      .insert(aggregateStreams)
      .values({
        tenantId,
        aggregateType,
        aggregateId,
        lastSequence: sequence,
        lastHash: hash,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [
          aggregateStreams.tenantId,
          aggregateStreams.aggregateType,
          aggregateStreams.aggregateId,
        ],
        set: { lastSequence: sequence, lastHash: hash, updatedAt: sql`now()` },
      });
  }
}

export interface StreamEvent {
  readonly sequence: number;
  readonly hash: string | null;
  readonly previousHash: string | null;
}

/**
 * Verify a contiguous event slice: sequences must be gap-free and each hash must chain
 * onto the previous one.
 *
 * Returns the first problem found rather than throwing, so a replay tool can report
 * "corrupt from sequence N" instead of dying (§33.3 audit gap).
 */
export function verifyChain(
  eventsIn: readonly StreamEvent[],
): { ok: true } | { ok: false; atSequence: number; reason: string } {
  if (eventsIn.length === 0) return { ok: true };

  let expected = eventsIn[0]!.sequence;
  let previousHash: string | null = eventsIn[0]!.previousHash;

  for (const event of eventsIn) {
    if (event.sequence !== expected) {
      return {
        ok: false,
        atSequence: event.sequence,
        reason: `sequence gap: expected ${expected}, found ${event.sequence}`,
      };
    }
    if (previousHash !== null && event.previousHash !== previousHash) {
      return {
        ok: false,
        atSequence: event.sequence,
        reason: 'previous hash does not match the previous event',
      };
    }
    previousHash = event.hash;
    expected += 1;
  }
  return { ok: true };
}

/** Reject an append that would break the fact contract before it touches the database. */
export function assertAppendable(input: AppendEventInput): void {
  if (!input.tenant_id) {
    throw new ProtocolError('VALIDATION_FAILED', 'tenant_id is required for every event');
  }
  if (!input.event_type.includes('.')) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `event_type must be dotted past-tense, got ${JSON.stringify(input.event_type)}`,
    );
  }
  if (!input.subject.kind || !input.subject.id) {
    throw new ProtocolError('VALIDATION_FAILED', 'subject kind and id are required');
  }
  if (Number.isNaN(Date.parse(input.occurred_at))) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `occurred_at is not a timestamp: ${input.occurred_at}`,
    );
  }
  if (Number.isNaN(Date.parse(input.received_at))) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `received_at is not a timestamp: ${input.received_at}`,
    );
  }
}
