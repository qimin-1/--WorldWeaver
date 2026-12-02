/**
 * Perception integration tests against real PostgreSQL (§31.3, §14).
 *
 * Covers the stage-4 gate: duplicate delivery makes one observation (D-03), a clock error is
 * flagged rather than corrected (D-01), conflicting sources are preserved (D-04), and stale
 * state is reported as stale (D-02).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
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

import {
  convertCandidate,
  dedupeKeyFor,
  readTwin,
  recentObservations,
  recordCandidate,
  recordObservation,
  updateTwin,
} from './perception.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('observation intake (§14)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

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
  });

  function input(overrides: Partial<Parameters<typeof recordObservation>[1]> = {}) {
    const now = new Date().toISOString();
    return {
      tenantId,
      nodeId: null,
      connectorId: 'android-sms',
      externalId: 'sms-1',
      subjectType: 'device.phone',
      subjectId: 'device:phone-1',
      observationType: 'communication.sms.received',
      occurredAt: now,
      observedAt: now,
      receivedAt: now,
      normalizedData: { amount: 50, currency: 'CNY' },
      ...overrides,
    };
  }

  it('records a new observation', async () => {
    const result = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input()),
    );
    expect(result.outcome).toBe('inserted');
    expect(result.clock.suspect).toBe(false);

    const rows = await db.select().from(tables.observations);
    expect(rows).toHaveLength(1);
  });

  it('D-03: a resent message with the same source id yields one row', async () => {
    const first = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input()),
    );
    const second = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input()),
    );
    const third = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input()),
    );

    expect(first.outcome).toBe('inserted');
    expect(second.outcome).toBe('merged');
    expect(third.outcome).toBe('merged');
    expect(second.observationId).toBe(first.observationId);
    expect(await db.select().from(tables.observations)).toHaveLength(1);
  });

  it('treats the same text from a different source as a separate fact', async () => {
    const a = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input({ connectorId: 'connector-a', externalId: 'x1' })),
    );
    const b = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input({ connectorId: 'connector-b', externalId: 'y1' })),
    );

    expect(a.observationId).not.toBe(b.observationId);
    expect(await db.select().from(tables.observations)).toHaveLength(2);
  });

  it('D-01: flags a clock error instead of correcting the timestamp', async () => {
    const received = '2026-12-02T02:00:00.000Z';
    const future = '2026-12-02T04:00:00.000Z';

    const result = await withTransaction(pool, async (_tx, client) =>
      recordObservation(createTx(client), input({ occurredAt: future, receivedAt: received })),
    );

    expect(result.clock.suspect).toBe(true);

    const rows = await db.select().from(tables.observations);
    expect(rows[0]!.clockSuspect).toBe(true);
    // The original value is preserved: the device clock is broken, and that is evidence.
    expect(rows[0]!.occurredAt.toISOString()).toBe(future);
    expect((rows[0]!.qualityFlags as string[]).some((flag) => flag.includes('clock'))).toBe(true);
  });

  it('builds a content-based dedupe key when there is no source id', () => {
    const withId = dedupeKeyFor({ ...input({ externalId: 'abc' }), tenantId });
    expect(withId).toBe('src:android-sms:abc');

    // Fix the instant: a content-based key intentionally includes occurrence time, so two
    // calls at different times are different facts.
    const occurredAt = '2026-12-02T02:00:00.000Z';
    const base = { ...input({ externalId: null, occurredAt }), tenantId };

    const withoutId = dedupeKeyFor(base);
    // Content-based keys are pipe-separated; source-id keys are colon-separated.
    expect(withoutId.startsWith('cmp|')).toBe(true);

    // Same content and time: same key. Different content: different key.
    const sameAgain = dedupeKeyFor({ ...base });
    const different = dedupeKeyFor({ ...base, normalizedData: { amount: 60 } });
    expect(sameAgain).toBe(withoutId);
    expect(different).not.toBe(withoutId);

    // Key order in the payload must not matter.
    const reordered = dedupeKeyFor({
      ...base,
      normalizedData: { currency: 'CNY', amount: 50 },
    });
    expect(reordered).toBe(withoutId);
  });

  it('lists recent observations newest first', async () => {
    const older = new Date(Date.now() - 60_000).toISOString();
    const newer = new Date().toISOString();

    await withTransaction(pool, async (_tx, client) =>
      recordObservation(
        createTx(client),
        input({ externalId: 'a', occurredAt: older, receivedAt: newer }),
      ),
    );
    await withTransaction(pool, async (_tx, client) =>
      recordObservation(
        createTx(client),
        input({ externalId: 'b', occurredAt: newer, receivedAt: newer }),
      ),
    );

    const recent = await withTransaction(pool, async (_tx, client) =>
      recentObservations(createTx(client), tenantId, 'device:phone-1'),
    );
    expect(recent).toHaveLength(2);
    expect(recent[0]!.occurredAt).toBe(newer);
  });
});

describe.skipIf(!hasTestDatabase)('digital twin (§14.4, §6.3)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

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
  });

  it('merges a sole claimant and reports freshness', async () => {
    const now = new Date();
    const state = await withTransaction(pool, async (_tx, client) =>
      updateTwin(
        createTx(client),
        {
          tenantId,
          subjectType: 'device.phone',
          subjectId: 'phone-1',
          state: { battery: 80, charging: false },
          sourceId: 'android-app',
          observedAt: now.toISOString(),
          freshnessTtlSeconds: 300,
        },
        now.getTime(),
      ),
    );

    expect(state.state).toEqual({ battery: 80, charging: false });
    expect(state.conflicts).toHaveLength(0);
    expect(state.stale).toBe(false);
  });

  it('D-04: two sources disagreeing produces a conflict, not a silent overwrite', async () => {
    const now = new Date();
    const observed = now.toISOString();

    await withTransaction(pool, async (_tx, client) =>
      updateTwin(
        createTx(client),
        {
          tenantId,
          subjectType: 'server',
          subjectId: 'n1',
          state: { service_state: 'active' },
          sourceId: 'node-agent',
          observedAt: observed,
          freshnessTtlSeconds: 300,
        },
        now.getTime(),
      ),
    );

    const second = await withTransaction(pool, async (_tx, client) =>
      updateTwin(
        createTx(client),
        {
          tenantId,
          subjectType: 'server',
          subjectId: 'n1',
          state: { service_state: 'stopped' },
          sourceId: 'uptime-monitor',
          observedAt: observed,
          freshnessTtlSeconds: 300,
        },
        now.getTime(),
      ),
    );

    expect(second.conflicts).toHaveLength(1);
    expect(second.conflicts[0]).toMatchObject({
      field: 'service_state',
      claimed: 'stopped',
      existing: 'active',
      source: 'uptime-monitor',
    });
  });

  it('D-02: reports stale once the TTL elapses, keeping the last known value', async () => {
    const base = Date.now();
    await withTransaction(pool, async (_tx, client) =>
      updateTwin(
        createTx(client),
        {
          tenantId,
          subjectType: 'device.phone',
          subjectId: 'phone-2',
          state: { online: true },
          sourceId: 'app',
          observedAt: new Date(base).toISOString(),
          freshnessTtlSeconds: 60,
        },
        base,
      ),
    );

    const later = await withTransaction(pool, async (_tx, client) =>
      readTwin(createTx(client), tenantId, 'device.phone', 'phone-2', base + 120_000),
    );

    expect(later).not.toBeNull();
    expect(later!.stale).toBe(true);
    // The last known value is kept — it is reported as possibly outdated, not deleted.
    expect(later!.state).toEqual({ online: true });
  });

  it('marks stale when the source is offline even if recent', async () => {
    const now = Date.now();
    const state = await withTransaction(pool, async (_tx, client) =>
      updateTwin(
        createTx(client),
        {
          tenantId,
          subjectType: 'device.phone',
          subjectId: 'phone-3',
          state: { battery: 40 },
          sourceId: 'app',
          observedAt: new Date(now).toISOString(),
          freshnessTtlSeconds: 300,
          sourceOnline: false,
        },
        now,
      ),
    );

    expect(state.stale).toBe(true);
  });
});

describe.skipIf(!hasTestDatabase)('action candidates (§14.6)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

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
  });

  function candidateInput(dedupKey = 'overdue:phone-1:2026-12') {
    return {
      tenantId,
      subjectType: 'device.phone',
      subjectId: 'phone-1',
      kind: 'payment_due',
      payload: { amount: 50 },
      dedupKey,
    };
  }

  it('updates an open candidate instead of duplicating it', async () => {
    const first = await withTransaction(pool, async (_tx, client) =>
      recordCandidate(createTx(client), candidateInput()),
    );
    const second = await withTransaction(pool, async (_tx, client) =>
      recordCandidate(createTx(client), {
        ...candidateInput(),
        payload: { amount: 50, evidence: 'second sms' },
      }),
    );

    expect(first.outcome).toBe('created');
    expect(second.outcome).toBe('updated');
    expect(second.id).toBe(first.id);

    const rows = await db.select().from(tables.actionCandidates);
    expect(rows).toHaveLength(1);
    expect((rows[0]!.payload as Record<string, unknown>)['evidence']).toBe('second sms');
  });

  it('creates a new candidate when a dismissed one recurs', async () => {
    const first = await withTransaction(pool, async (_tx, client) =>
      recordCandidate(createTx(client), candidateInput()),
    );

    await db
      .update(tables.actionCandidates)
      .set({ status: 'dismissed' })
      .where(eq(tables.actionCandidates.id, first.id));

    const second = await withTransaction(pool, async (_tx, client) =>
      recordCandidate(createTx(client), candidateInput()),
    );
    expect(second.outcome).toBe('created');
    expect(second.id).not.toBe(first.id);
  });

  it('links a converted candidate to its task so it is not proposed again', async () => {
    const created = await withTransaction(pool, async (_tx, client) =>
      recordCandidate(createTx(client), candidateInput()),
    );
    await withTransaction(pool, async (_tx, client) =>
      convertCandidate(createTx(client), tenantId, created.id, 'task-1'),
    );

    const rows = await db.select().from(tables.actionCandidates);
    expect(rows[0]!.status).toBe('converted');
    expect(rows[0]!.taskId).toBe('task-1');
  });
});
