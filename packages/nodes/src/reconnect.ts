/**
 * Node reconnect backfill (WH-SPEC-001 §21.1, §21.4; acceptance ND-01).
 *
 * A node buffers facts locally while disconnected, assigns each a client sequence, and replays
 * them on reconnect. The centre's obligations:
 *
 *  - **Idempotent replay.** A reconnect may resend facts the centre already stored (the ack was
 *    lost). Duplicates are counted and skipped, never written twice.
 *  - **Explicit gaps.** A node that had to drop buffered facts reports a hole in the sequence.
 *    The centre records `node.event_gap` with the missing range instead of accepting a silently
 *    partial history — and it does not advance the resume point past the hole.
 *  - **Revoked stays revoked.** A revoked or quarantined node cannot replay its way back in.
 *
 * The resume point is derived from stored events, not from the caller's claim, so a node cannot
 * skip facts by reporting a higher sequence than it actually sent.
 */

import { and, eq } from 'drizzle-orm';

import { NODE_EVENTS, ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

export interface BufferedNodeEvent {
  /** Per-node, starting at 1, never reused. */
  readonly sequence: number;
  readonly kind: 'audit' | 'telemetry';
  /** The original event type, preserved in the payload for the archive. */
  readonly eventType: string;
  readonly occurredAt: string;
  readonly payload: Record<string, unknown>;
}

export interface ReconnectInput {
  readonly tenantId: string;
  readonly nodeId: string;
  /** First sequence the node expects the centre to be missing. */
  readonly resumeFrom: number;
  readonly events: readonly BufferedNodeEvent[];
  readonly nowMs: number;
}

export interface ReconnectResult {
  readonly accepted: number;
  readonly duplicates: number;
  /** First sequence the centre still needs, after skipping a hole. */
  readonly nextExpected: number;
  readonly gaps: readonly number[];
  readonly resyncRequired: boolean;
}

const MAX_BATCH = 1000;

function storedKeys(rows: readonly { key: string | null }[], nodeId: string): Set<number> {
  const prefix = `node:${nodeId}:`;
  const sequences = new Set<number>();
  for (const row of rows) {
    if (row.key === null || !row.key.startsWith(prefix)) continue;
    const parsed = Number.parseInt(row.key.slice(prefix.length), 10);
    if (Number.isInteger(parsed) && parsed > 0) sequences.add(parsed);
  }
  return sequences;
}

/**
 * The highest sequence the centre can vouch for contiguously.
 *
 * Stored events are the truth, so this is computed from them rather than from a cursor a node
 * could advance by lying.
 */
export async function nodeSyncState(
  tx: Db | Tx,
  tenantId: string,
  nodeId: string,
): Promise<{ lastContiguousSequence: number; stored: number }> {
  const rows = await tx
    .select({ data: tables.events.data })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.tenantId, tenantId),
        eq(tables.events.aggregateType, 'node'),
        eq(tables.events.aggregateId, nodeId),
        eq(tables.events.eventType, NODE_EVENTS.buffered),
      ),
    );

  const sequences = new Set<number>();
  for (const row of rows) {
    const value = (row.data as { client_sequence?: unknown }).client_sequence;
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) sequences.add(value);
  }

  let contiguous = 0;
  while (sequences.has(contiguous + 1)) contiguous += 1;
  return { lastContiguousSequence: contiguous, stored: sequences.size };
}

export async function acceptReconnect(tx: Tx, input: ReconnectInput): Promise<ReconnectResult> {
  if (!Number.isInteger(input.resumeFrom) || input.resumeFrom < 1) {
    throw new ProtocolError('VALIDATION_FAILED', 'resumeFrom must be a positive integer');
  }
  if (input.events.length > MAX_BATCH) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `a reconnect may carry at most ${MAX_BATCH} events`,
    );
  }

  const [node] = await tx
    .select()
    .from(tables.nodes)
    .where(and(eq(tables.nodes.tenantId, input.tenantId), eq(tables.nodes.id, input.nodeId)))
    .for('update');

  if (node === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `node ${input.nodeId} does not exist`);
  }
  if (node.status === 'revoked' || node.status === 'quarantined') {
    throw new ProtocolError('PERMISSION_DENIED', `node is ${node.status}; it may not reconnect`, {
      details: { status: node.status },
    });
  }

  const stored = await tx
    .select({ key: tables.events.idempotencyKey })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.tenantId, input.tenantId),
        eq(tables.events.aggregateType, 'node'),
        eq(tables.events.aggregateId, input.nodeId),
        eq(tables.events.eventType, NODE_EVENTS.buffered),
      ),
    );
  const seen = storedKeys(stored, input.nodeId);

  const ordered = [...input.events].sort((a, b) => a.sequence - b.sequence);
  const store = new EventStore(tx);
  let accepted = 0;
  let duplicates = 0;

  for (const event of ordered) {
    if (!Number.isInteger(event.sequence) || event.sequence < 1) {
      throw new ProtocolError('VALIDATION_FAILED', 'event sequences must be positive integers');
    }
    if (event.kind !== 'audit' && event.kind !== 'telemetry') {
      throw new ProtocolError('VALIDATION_FAILED', `unknown node event kind ${String(event.kind)}`);
    }

    // Already stored: the centre has it. Counting it as a duplicate is deliberate — "already had
    // it" and "received it twice" lead to the same action. `resumeFrom` is advisory only; the
    // resume point is derived from stored facts below, so a node cannot skip by claiming a
    // higher sequence than it sent.
    if (seen.has(event.sequence)) {
      duplicates += 1;
      continue;
    }

    await store.append(
      {
        tenant_id: input.tenantId,
        occurred_at: event.occurredAt,
        received_at: new Date(input.nowMs).toISOString(),
        source: { kind: 'node', id: input.nodeId, node_id: input.nodeId },
        subject: { kind: 'node', id: input.nodeId },
        idempotency_key: `node:${input.nodeId}:${event.sequence}`,
        sensitivity: 'internal',
        event_type: NODE_EVENTS.buffered,
        data: {
          client_sequence: event.sequence,
          kind: event.kind,
          event_type: event.eventType,
          occurred_at: event.occurredAt,
          payload: event.payload,
        },
      },
      newId(),
    );
    seen.add(event.sequence);
    accepted += 1;
  }

  // Anything missing between the first hole and the highest stored sequence is a hole. The node
  // dropped it (buffer overflow); the centre records the exact range and does not pretend the
  // history is contiguous.
  const highest = seen.size === 0 ? 0 : Math.max(...seen);
  let nextExpected = 1;
  while (seen.has(nextExpected)) nextExpected += 1;

  const gaps: number[] = [];
  for (let sequence = nextExpected; sequence <= highest && gaps.length < 100; sequence += 1) {
    if (!seen.has(sequence)) gaps.push(sequence);
  }

  await tx
    .update(tables.nodes)
    .set({
      online: true,
      ...(node.status === 'offline' || node.status === 'recovering' ? { status: 'active' } : {}),
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.nodes.id, input.nodeId));

  if (gaps.length > 0) {
    await store.append(
      {
        tenant_id: input.tenantId,
        occurred_at: new Date(input.nowMs).toISOString(),
        received_at: new Date(input.nowMs).toISOString(),
        source: { kind: 'system', id: 'node-reconnect' },
        subject: { kind: 'node', id: input.nodeId },
        sensitivity: 'internal',
        event_type: NODE_EVENTS.gapDetected,
        data: {
          resume_from: input.resumeFrom,
          missing_sequences: gaps,
          accepted,
          duplicates,
        },
      },
      newId(),
    );
  }

  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'node', id: input.nodeId, node_id: input.nodeId },
      subject: { kind: 'node', id: input.nodeId },
      sensitivity: 'internal',
      event_type: NODE_EVENTS.reconnected,
      data: {
        resume_from: input.resumeFrom,
        accepted,
        duplicates,
        next_expected: nextExpected,
        gaps,
      },
    },
    newId(),
  );

  return {
    accepted,
    duplicates,
    nextExpected,
    gaps,
    resyncRequired: gaps.length > 0,
  };
}
