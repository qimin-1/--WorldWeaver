/**
 * Presence-session integration tests against real PostgreSQL (§31.3, §10.3, §10.4).
 *
 * The gate these cover (§35.4):
 *  - an agent that has not entered a region gets no region capability (covered by the session
 *    check returning PRESENCE_SESSION_EXPIRED for an unknown id);
 *  - leaving or expiring invalidates immediately;
 *  - capacity is enforced, and observers do not consume worker slots;
 *  - revocation is a status change that the very next call observes.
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
  assertSessionUsable,
  closeSession,
  enterRegion,
  expireElapsedSessions,
  revokeSession,
  sessionsInRegion,
} from './presence.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const REGION_CAPABILITIES = ['server.metrics.read.v1', 'server.service.status.v1'];

describe.skipIf(!hasTestDatabase)('presence sessions (§10.3, §10.4)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let regionId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 6 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
    regionId = newId();
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Server Region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
  });

  function enterInput(overrides: Partial<Parameters<typeof enterRegion>[1]> = {}) {
    return {
      tenantId,
      regionId,
      agentInstanceId: `agent-${newId()}`,
      taskId: `task-${newId()}`,
      purpose: 'worker' as const,
      requestedCapabilities: ['server.metrics.read.v1'],
      regionCapabilities: REGION_CAPABILITIES,
      dataScope: { node_ids: ['n1'] },
      policyVersion: 1,
      nowMs: Date.now(),
      ...overrides,
    };
  }

  it('creates an active session bound to the task and region', async () => {
    const session = await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput()),
    );
    expect(session.allowedCapabilities).toEqual(['server.metrics.read.v1']);
    expect(session.regionId).toBe(regionId);

    const rows = await db
      .select()
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, session.id));
    expect(rows[0]!.status).toBe('active');
    expect(rows[0]!.purpose).toBe('worker');
  });

  it('refuses to enter a region that is not active (§10.2)', async () => {
    await db
      .update(tables.regions)
      .set({ actualState: 'paused' })
      .where(eq(tables.regions.id, regionId));

    await expect(
      withTransaction(pool, async (_tx, client) => enterRegion(createTx(client), enterInput())),
    ).rejects.toMatchObject({ code: 'REGION_NOT_ACTIVE' });
  });

  it('refuses capabilities the region does not provide', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(
          createTx(client),
          enterInput({ requestedCapabilities: ['payment.recharge.execute.v1'] }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('refuses an empty capability set', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(createTx(client), enterInput({ requestedCapabilities: [] })),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('enforces the worker limit (§10.4)', async () => {
    const capacity = { max_workers: 1 };

    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ capacity })),
    );
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(createTx(client), enterInput({ capacity })),
      ),
    ).rejects.toMatchObject({ code: 'REGION_CAPACITY_FULL' });
  });

  it('lets observers use their own slots without consuming worker capacity', async () => {
    const capacity = { max_workers: 1, max_observers: 2 };

    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ capacity, purpose: 'worker' })),
    );
    // Two observers still fit even though the worker slot is taken.
    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ capacity, purpose: 'observer' })),
    );
    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ capacity, purpose: 'observer' })),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(createTx(client), enterInput({ capacity, purpose: 'observer' })),
      ),
    ).rejects.toMatchObject({ code: 'REGION_CAPACITY_FULL' });
  });

  it('does not count an elapsed session against capacity before a sweeper runs', async () => {
    const capacity = { max_workers: 1, session_ttl_seconds: 60 };
    const base = Date.now();

    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ capacity, nowMs: base })),
    );

    // Well past the TTL: the next admission must succeed even though the old row is still
    // marked 'active' (the sweeper has not run).
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(createTx(client), enterInput({ capacity, nowMs: base + 120_000 })),
      ),
    ).resolves.toBeTruthy();
  });

  it('validates a session on every call and refuses an unknown one', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertSessionUsable(createTx(client), tenantId, newId(), 'server.metrics.read.v1'),
      ),
    ).rejects.toMatchObject({ code: 'PRESENCE_SESSION_EXPIRED' });
  });

  it('refuses a capability outside the session set (filter #2, §11.2)', async () => {
    const session = await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput()),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertSessionUsable(createTx(client), tenantId, session.id, 'server.service.status.v1'),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertSessionUsable(createTx(client), tenantId, session.id, 'server.metrics.read.v1'),
      ),
    ).resolves.toMatchObject({ regionId, taskId: session.taskId });
  });

  it('refuses an expired session immediately (leaving invalidates)', async () => {
    const base = Date.now();
    const session = await withTransaction(pool, async (_tx, client) =>
      enterRegion(
        createTx(client),
        enterInput({ capacity: { session_ttl_seconds: 60 }, nowMs: base }),
      ),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertSessionUsable(
          createTx(client),
          tenantId,
          session.id,
          'server.metrics.read.v1',
          base + 120_000,
        ),
      ),
    ).rejects.toMatchObject({ code: 'PRESENCE_SESSION_EXPIRED' });
  });

  it('revocation is observed by the very next call (§30.6)', async () => {
    const session = await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput()),
    );

    const revoked = await withTransaction(pool, async (_tx, client) =>
      revokeSession(createTx(client), tenantId, session.id, 'user stop'),
    );
    expect(revoked).toBe(true);

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertSessionUsable(createTx(client), tenantId, session.id, 'server.metrics.read.v1'),
      ),
    ).rejects.toMatchObject({ code: 'PRESENCE_SESSION_EXPIRED' });

    // Revoking twice is a no-op, not an error.
    expect(
      await withTransaction(pool, async (_tx, client) =>
        revokeSession(createTx(client), tenantId, session.id, 'again'),
      ),
    ).toBe(false);
  });

  it('closing a session frees capacity but keeps the row for audit', async () => {
    const capacity = { max_workers: 1 };
    const session = await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ capacity })),
    );

    await withTransaction(pool, async (_tx, client) =>
      closeSession(createTx(client), tenantId, session.id),
    );

    const rows = await db
      .select()
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, session.id));
    expect(rows[0]!.status).toBe('closed');
    expect(rows[0]!.closedAt).not.toBeNull();

    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(createTx(client), enterInput({ capacity })),
      ),
    ).resolves.toBeTruthy();
  });

  it('expires elapsed sessions in a sweep', async () => {
    const base = Date.now();
    await withTransaction(pool, async (_tx, client) =>
      enterRegion(
        createTx(client),
        enterInput({ capacity: { session_ttl_seconds: 60 }, nowMs: base }),
      ),
    );

    const swept = await withTransaction(pool, async (_tx, client) =>
      expireElapsedSessions(createTx(client), tenantId, base + 120_000),
    );
    expect(swept).toBe(1);

    const active = await withTransaction(pool, async (_tx, client) =>
      sessionsInRegion(createTx(client), tenantId, regionId, base + 120_000),
    );
    expect(active).toHaveLength(0);
  });

  it('clamps the session lifetime to the task deadline', async () => {
    const base = Date.now();
    const session = await withTransaction(pool, async (_tx, client) =>
      enterRegion(
        createTx(client),
        enterInput({
          capacity: { session_ttl_seconds: 900 },
          nowMs: base,
          taskDeadlineMs: base + 60_000,
        }),
      ),
    );
    // 60s task deadline beats the 900s region default.
    expect(new Date(session.expiresAt).getTime()).toBe(base + 60_000);
  });

  it('refuses when the task deadline has already passed', async () => {
    const base = Date.now();
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enterRegion(createTx(client), enterInput({ nowMs: base, taskDeadlineMs: base - 1000 })),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('lists who is inside a region for the world map', async () => {
    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ purpose: 'worker' })),
    );
    await withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), enterInput({ purpose: 'observer' })),
    );

    const inside = await withTransaction(pool, async (_tx, client) =>
      sessionsInRegion(createTx(client), tenantId, regionId),
    );
    expect(inside).toHaveLength(2);
    expect(inside.map((s) => s.purpose).sort()).toEqual(['observer', 'worker']);
  });
});
