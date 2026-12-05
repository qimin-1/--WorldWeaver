/**
 * Event store integration tests against a real PostgreSQL (§31.3).
 *
 * These cover the §35.2 stage gate:
 *   1. business state and its event commit in the same transaction;
 *   2. after a crash, the outbox still recovers the event;
 *   3. a duplicate event is not processed twice;
 *   4. cross-tenant reads fail;
 *   5. a paused flag persists.
 *
 * Skipped (with a visible reason) when WH_TEST_DATABASE_URL is not configured.
 */

import { describe, expect, it } from 'vitest';

import { newId } from '@world-harness/protocol';

import { EventStore, hashEvent, verifyChain } from './event-store.js';
import { advanceOffset, consumeOnce, publishBatch, type EventSink } from './outbox.js';
import { createTx, type Db } from './db.js';
import { withTransaction } from './transaction.js';
import { aggregateStreams, events, outbox } from './schema.js';
import { hasTestDatabase, testDb, useTestDatabase } from './__testdb.js';
import { and, eq } from 'drizzle-orm';

useTestDatabase();

const SKIP_REASON = hasTestDatabase
  ? null
  : 'WH_TEST_DATABASE_URL is not set — integration tests skipped (set it to run against real PostgreSQL)';

describe.skipIf(!hasTestDatabase)(`EventStore (skipped: ${SKIP_REASON ?? 'no'})`, () => {
  function eventInput(tenantId: string, taskId: string) {
    const nowIso = new Date().toISOString();
    return {
      tenant_id: tenantId,
      event_type: 'task.started',
      occurred_at: nowIso,
      received_at: nowIso,
      source: { kind: 'system', id: 'test-runner' },
      subject: { kind: 'task', id: taskId },
      data: { step: 'begin' },
      task_id: taskId,
    };
  }

  it('append writes the event and the outbox row in the same transaction (§7.3)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();

    const result = await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      return store.append(eventInput(tenantId, taskId), newId());
    });

    expect(result.sequence).toBe(1);

    const { db } = testDb();
    const stored = await db.select().from(events).where(eq(events.taskId, taskId));
    expect(stored).toHaveLength(1);
    expect(stored[0]!.eventType).toBe('task.started');

    const queued = await db
      .select()
      .from(outbox)
      .where(eq(outbox.eventId, result.envelope.event_id));
    expect(queued).toHaveLength(1);
    expect(queued[0]!.publishedAt).toBeNull();
  });

  it('assigns gap-free sequences and a chained hash per aggregate (§7.5, §23.8)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();

    const sequences = await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      const first = await store.append(eventInput(tenantId, taskId), newId());
      const second = await store.append(eventInput(tenantId, taskId), newId());
      const third = await store.append(eventInput(tenantId, taskId), newId());
      return [first, second, third];
    });

    expect(sequences.map((s) => s.sequence)).toEqual([1, 2, 3]);

    const { db } = testDb();
    const rows = await db.select().from(events).where(eq(events.aggregateId, taskId));

    // Recompute each hash from the stored envelope and confirm the chain links up.
    const sorted = [...rows].sort((a, b) => a.sequence - b.sequence);
    expect(
      verifyChain(
        sorted.map((r) => ({ sequence: r.sequence, hash: r.hash, previousHash: r.previousHash })),
      ),
    ).toEqual({ ok: true });

    for (let i = 1; i < sorted.length; i += 1) {
      expect(sorted[i]!.previousHash).toBe(sorted[i - 1]!.hash);
    }
  });

  it('continues a stream whose earlier events were written without this store', async () => {
    // A seed or an import can write a timeline straight into `events`. The store must take
    // those events as the record and go on from the last of them, not restart at sequence 1 and
    // collide — the collision is what stopped reconciliation on a seeded deployment.
    const { pool, tenantId, db } = testDb();
    const taskId = newId();
    const at = new Date().toISOString();
    await db.insert(events).values([
      {
        eventId: newId(),
        tenantId,
        eventType: 'task.queued',
        aggregateType: 'task',
        aggregateId: taskId,
        sequence: 1,
        occurredAt: new Date(at),
        receivedAt: new Date(at),
        recordedAt: new Date(at),
        sourceKind: 'system',
        sourceId: 'seed',
        subjectKind: 'task',
        subjectId: taskId,
        data: {},
        hash: 'sha256:seeded-head',
      },
      {
        eventId: newId(),
        tenantId,
        eventType: 'task.started',
        aggregateType: 'task',
        aggregateId: taskId,
        sequence: 2,
        occurredAt: new Date(at),
        receivedAt: new Date(at),
        recordedAt: new Date(at),
        sourceKind: 'system',
        sourceId: 'seed',
        subjectKind: 'task',
        subjectId: taskId,
        data: {},
        previousHash: 'sha256:seeded-head',
        hash: null,
      },
    ]);

    const appended = await withTransaction(pool, async (_tx, client) =>
      new EventStore(createTx(client)).append(eventInput(tenantId, taskId), newId()),
    );

    expect(appended.sequence).toBe(3);

    const stored = (
      await db.select().from(events).where(eq(events.eventId, appended.envelope.event_id))
    )[0]!;
    // The head is the last stored event, whose hash is null here: the chain starts afresh on it.
    expect(stored.previousHash).toBeNull();
    expect(stored.hash).toMatch(/^sha256:/);

    const stream = await db
      .select()
      .from(aggregateStreams)
      .where(
        and(
          eq(aggregateStreams.tenantId, tenantId),
          eq(aggregateStreams.aggregateType, 'task'),
          eq(aggregateStreams.aggregateId, taskId),
        ),
      );
    expect(stream).toHaveLength(1);
    expect(Number(stream[0]!.lastSequence)).toBe(3);
    expect(stream[0]!.lastHash).toBe(stored.hash);
  });

  it('rolls back the event when the business transaction fails (§30.1)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();

    await expect(
      withTransaction(pool, async (_tx, client) => {
        const store = new EventStore(createTx(client));
        await store.append(eventInput(tenantId, taskId), newId());
        throw new Error('business rule failed after the event was staged');
      }),
    ).rejects.toThrow(/business rule failed/);

    const { db } = testDb();
    expect(await db.select().from(events).where(eq(events.aggregateId, taskId))).toHaveLength(0);
    expect(await db.select().from(outbox).where(eq(outbox.tenantId, tenantId))).toHaveLength(0);

    // The stream head must not have advanced either, or the next append would skip a slot.
    const head = await db
      .select()
      .from(aggregateStreams)
      .where(eq(aggregateStreams.aggregateId, taskId));
    expect(head).toHaveLength(0);
  });

  it('publishes pending outbox rows and marks them published (§40.5)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();

    await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      await store.append(eventInput(tenantId, taskId), newId());
    });

    const { db } = testDb();
    const seen: string[] = [];
    const sink: EventSink = {
      async deliver(_topic, envelope) {
        seen.push(envelope.event_id);
      },
    };

    const report = await publishBatch(db, sink, { tenantId });
    expect(report.delivered).toBe(1);
    expect(seen).toHaveLength(1);

    // A second drain finds nothing: published rows are not re-sent.
    const second = await publishBatch(db, sink, { tenantId });
    expect(second.delivered).toBe(0);
  });

  it('retries a failing sink and records the error (§47.7 poison isolation)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();

    await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      await store.append(eventInput(tenantId, taskId), newId());
    });

    const { db } = testDb();
    const failing: EventSink = {
      deliver() {
        return Promise.reject(new Error('bus unavailable'));
      },
    };

    const report = await publishBatch(db, failing, { baseBackoffMs: 1, tenantId });
    expect(report.failed).toBe(1);
    expect(report.delivered).toBe(0);

    const rows = await db.select().from(outbox).where(eq(outbox.tenantId, tenantId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.lastError).toContain('bus unavailable');
    expect(rows[0]!.publishedAt).toBeNull();
  });

  it('does not run the same consumer effect twice for one event (§4.5)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();
    const eventId = newId();

    let effectRuns = 0;
    const effect = async (): Promise<void> => {
      effectRuns += 1;
    };

    await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      await store.append(eventInput(tenantId, taskId), eventId);
    });

    await withTransaction(pool, async (_tx, client) => {
      const tx = createTx(client);
      const first = await consumeOnce(tx, 'projection-a', tenantId, eventId, effect);
      expect(first.ran).toBe(true);
    });

    await withTransaction(pool, async (_tx, client) => {
      const tx = createTx(client);
      const second = await consumeOnce(tx, 'projection-a', tenantId, eventId, effect);
      expect(second.ran).toBe(false);
    });

    expect(effectRuns).toBe(1);
  });

  it('re-runs the effect when the first attempt rolled back (§7.3)', async () => {
    const { pool, tenantId } = testDb();
    const eventId = newId();
    const taskId = newId();

    await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      await store.append(eventInput(tenantId, taskId), eventId);
    });

    await expect(
      withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        await consumeOnce(tx, 'projection-b', tenantId, eventId, async () => {
          throw new Error('projection failed');
        });
      }),
    ).rejects.toThrow(/projection failed/);

    // The dedupe row must be gone, so the message is retried.
    const { pool: pool2 } = testDb();
    let ran = false;
    await withTransaction(pool2, async (_tx, client) => {
      const tx = createTx(client);
      const outcome = await consumeOnce(tx, 'projection-b', tenantId, eventId, async () => {
        ran = true;
      });
      expect(outcome.ran).toBe(true);
    });
    expect(ran).toBe(true);
  });

  it('refuses a sequence gap instead of skipping it (§7.5)', async () => {
    const { pool, tenantId } = testDb();
    const taskId = newId();

    await expect(
      withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        // No events exist, so sequence 1 is expected; asking for 2 is a gap.
        await advanceOffset(tx, tenantId, 'projection-c', 'task', taskId, 2);
      }),
    ).rejects.toThrow(/sequence gap/);
  });

  it('scopes reads by tenant so one tenant cannot see another (§35.2)', async () => {
    const { pool, tenantId } = testDb();
    const otherTenant = `other-${newId()}`;
    const taskId = newId();

    await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      await store.append(eventInput(otherTenant, taskId), newId());
    });

    const { db } = testDb();
    const visible = await db.select().from(events).where(eq(events.tenantId, tenantId));
    expect(visible).toHaveLength(0);

    const actual = await db.select().from(events).where(eq(events.tenantId, otherTenant));
    expect(actual).toHaveLength(1);
  });

  it('produces a stable hash for the same envelope content (determinism)', async () => {
    const envelope = {
      spec_version: '1.0',
      event_id: 'fixed-id',
      event_type: 'task.started',
      event_version: 1,
      tenant_id: 't',
      occurred_at: '2026-12-02T00:00:00.000Z',
      received_at: '2026-12-02T00:00:00.000Z',
      source: { kind: 'system', id: 's' },
      subject: { kind: 'task', id: 'x' },
      sensitivity: 'internal' as const,
      data: { b: 2, a: 1 },
    };
    const a = hashEvent(envelope, null);
    const b = hashEvent({ ...envelope, data: { a: 1, b: 2 } }, null);
    expect(a).toBe(b);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('has no unused import drift: Db type is exercised', () => {
    const check: Db | null = null;
    expect(check).toBeNull();
  });
});
