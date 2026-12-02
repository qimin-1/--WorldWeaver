/**
 * Node reconnect backfill (WH-SPEC-001 §21.1, §21.4; acceptance ND-01).
 *
 * Simulates an agent that was offline: it buffered facts with client sequences, maybe dropped a
 * few, and now replays them. The centre must accept each fact once, report duplicates, and record
 * the exact missing range instead of advancing past a hole.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';

import { acceptReconnect, nodeSyncState, type BufferedNodeEvent } from './reconnect.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('node reconnect backfill (ND-01)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let nodeId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
    nodeId = newId();
    await db.insert(tables.nodes).values({
      id: nodeId,
      tenantId,
      slug: `node-${nodeId.slice(0, 8)}`,
      hostname: 'node.example.invalid',
      os: 'linux',
      arch: 'x64',
      agentVersion: '0.1.0',
      status: 'offline',
      online: false,
    });
  });

  function event(sequence: number, kind: 'audit' | 'telemetry' = 'audit'): BufferedNodeEvent {
    return {
      sequence,
      kind,
      eventType: kind === 'audit' ? 'node.audit_fact' : 'node.telemetry_fact',
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      payload: { sequence },
    };
  }

  async function reconnect(resumeFrom: number, events: readonly BufferedNodeEvent[]) {
    return withTransaction(pool, async (_tx, client) =>
      acceptReconnect(createTx(client), {
        tenantId,
        nodeId,
        resumeFrom,
        events,
        nowMs: Date.now(),
      }),
    );
  }

  async function bufferedEventCount(): Promise<number> {
    const rows = await db
      .select({ eventId: tables.events.eventId })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'node.event_buffered'),
        ),
      );
    return rows.length;
  }

  it('accepts a replay, marks the node online, and moves it out of offline', async () => {
    const result = await reconnect(1, [event(1), event(2, 'telemetry'), event(3)]);

    expect(result).toEqual({
      accepted: 3,
      duplicates: 0,
      nextExpected: 4,
      gaps: [],
      resyncRequired: false,
    });

    const [node] = await db.select().from(tables.nodes).where(eq(tables.nodes.id, nodeId));
    expect(node!.online).toBe(true);
    expect(node!.status).toBe('active');

    // Stored events keep the original kind and client sequence.
    const stored = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'node.event_buffered'),
        ),
      )
      .orderBy(tables.events.sequence);
    expect(stored.map((row) => (row.data as { client_sequence: number }).client_sequence)).toEqual([
      1, 2, 3,
    ]);
    expect(stored[1]!.data).toMatchObject({ kind: 'telemetry' });
  });

  it('skips facts the centre already has, so a resent batch does not duplicate', async () => {
    await reconnect(1, [event(1), event(2), event(3)]);
    const again = await reconnect(2, [event(2), event(3), event(4)]);

    expect(again).toEqual({
      accepted: 1,
      duplicates: 2,
      nextExpected: 5,
      gaps: [],
      resyncRequired: false,
    });
    expect(await bufferedEventCount()).toBe(4);
  });

  it('records the missing range when the node had to drop facts', async () => {
    const gapped = await reconnect(1, [event(2), event(4)]);

    expect(gapped.accepted).toBe(2);
    expect(gapped.gaps).toEqual([1, 3]);
    expect(gapped.nextExpected).toBe(1);
    expect(gapped.resyncRequired).toBe(true);

    const [gapEvent] = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(eq(tables.events.tenantId, tenantId), eq(tables.events.eventType, 'node.event_gap')),
      );
    expect(gapEvent!.data).toMatchObject({ resume_from: 1, missing_sequences: [1, 3] });

    // If the node finds the dropped facts later, replaying them closes the hole.
    const filled = await reconnect(1, [event(1), event(3)]);
    expect(filled).toEqual({
      accepted: 2,
      duplicates: 0,
      nextExpected: 5,
      gaps: [],
      resyncRequired: false,
    });

    const state = await withTransaction(pool, async (_tx, client) =>
      nodeSyncState(createTx(client), tenantId, nodeId),
    );
    expect(state).toEqual({ lastContiguousSequence: 4, stored: 4 });
  });

  it('derives the resume point from stored facts, not from the node’s claim', async () => {
    await reconnect(1, [event(1)]);
    // The node claims everything up to 10 arrived, but only sends 2. The claim does not let it
    // skip: fact 2 is stored, and the next fact the centre needs is 3.
    const result = await reconnect(10, [event(2)]);

    expect(result.nextExpected).toBe(3);
    expect(result.gaps).toEqual([]);
    expect(await bufferedEventCount()).toBe(2);
  });

  it('refuses a revoked or quarantined node', async () => {
    for (const status of ['revoked', 'quarantined']) {
      await db.update(tables.nodes).set({ status }).where(eq(tables.nodes.id, nodeId));
      await expect(reconnect(1, [event(1)])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
  });

  it('refuses an unknown node and malformed batches', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        acceptReconnect(createTx(client), {
          tenantId,
          nodeId: newId(),
          resumeFrom: 1,
          events: [],
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await expect(reconnect(0, [])).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const tooMany = Array.from({ length: 1001 }, (_, index) => event(index + 1));
    await expect(reconnect(1, tooMany)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await expect(reconnect(1, [{ ...event(1), kind: 'gossip' as 'audit' }])).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('accepts an empty reconnect as a pure liveness signal', async () => {
    const result = await reconnect(1, []);
    expect(result).toMatchObject({ accepted: 0, duplicates: 0, nextExpected: 1, gaps: [] });

    const [node] = await db.select().from(tables.nodes).where(eq(tables.nodes.id, nodeId));
    expect(node!.online).toBe(true);
  });
});
