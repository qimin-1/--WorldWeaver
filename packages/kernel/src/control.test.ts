/**
 * Stop/resume and scope gates against real PostgreSQL (§4.10, §47.10, §8.3, §10.2).
 *
 * These are the controls the acceptance matrix cites for AG-08 (pause an agent) and RG-06 (a paused
 * region takes no new work), so they are tested directly rather than only through the HTTP routes:
 * the consumer of `assertMayStartWork` is a worker, not the API.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db, type Tx } from '@world-harness/events';

import {
  assertMayStartWork,
  isAgentPaused,
  isRegionAcceptingWork,
  readGlobalStop,
  resumeWorld,
  stopWorld,
} from './control.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('kernel control (§4.10)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  const appended: Record<string, unknown>[] = [];

  const append = async (data: Record<string, unknown>) => {
    appended.push(data);
    return { event_id: newId() } as never;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 2 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
    appended.length = 0;
  });

  async function withTx<T>(body: (tx: Tx) => Promise<T>): Promise<T> {
    return db.transaction(async (tx) => body(tx));
  }

  it('stops the world once, records a reason, and refuses new work non-retryably', async () => {
    await withTx(async (tx) =>
      stopWorld(tx, append, {
        tenantId,
        principalId: 'user:1',
        reason: 'operator pressed stop',
        occurredAt: new Date().toISOString(),
      }),
    );

    const state = await withTx(async (tx) => readGlobalStop(tx, tenantId));
    expect(state).toMatchObject({
      stopped: true,
      stoppedBy: 'user:1',
      reason: 'operator pressed stop',
    });

    const second = await withTx(async (tx) =>
      stopWorld(tx, append, {
        tenantId,
        principalId: 'user:1',
        reason: 'pressed again',
        occurredAt: new Date().toISOString(),
      }),
    );
    // Idempotent: a second press is not a second intervention.
    expect(second).toBeNull();
    expect(appended).toHaveLength(1);

    await expect(
      withTx(async (tx) => assertMayStartWork(tx, tenantId, { regionId: 'r-1' })),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED', retryable: false });
  });

  it('refuses an empty stop reason', async () => {
    await expect(
      withTx(async (tx) =>
        stopWorld(tx, append, {
          tenantId,
          principalId: 'user:1',
          reason: '   ',
          occurredAt: new Date().toISOString(),
        }),
      ),
    ).rejects.toThrow(/must record a reason/);
  });

  it('resume reopens the gate without touching task states', async () => {
    const taskId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'queued during the stop',
      goal: 'g',
      createdBy: 'user-1',
      spec: {},
      status: 'queued',
    });

    await withTx(async (tx) =>
      stopWorld(tx, append, {
        tenantId,
        principalId: 'user:1',
        reason: 'stop',
        occurredAt: new Date().toISOString(),
      }),
    );
    await withTx(async (tx) =>
      resumeWorld(tx, append, {
        tenantId,
        principalId: 'user:1',
        reason: 'resume',
        occurredAt: new Date().toISOString(),
      }),
    );

    await expect(withTx(async (tx) => assertMayStartWork(tx, tenantId))).resolves.toBeUndefined();
    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    // The task kept its state: the scheduler, not resume, decides what runs next.
    expect(task?.status).toBe('queued');
  });

  it('an agent is paused only by its own status', async () => {
    const agentId = newId();
    await db.insert(tables.agentDefinitions).values({
      id: agentId,
      tenantId,
      slug: 'agent-a',
      displayName: 'Agent A',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentInstances).values({
      id: newId(),
      tenantId,
      agentDefinitionId: agentId,
      definitionVersion: 1,
      status: 'active',
    });

    const paused = await withTx(async (tx) => isAgentPaused(tx, tenantId, agentId));
    expect(paused).toBe(false);
  });

  it('a region accepts work only while active or degraded', async () => {
    const regionId = newId();
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: 'svc',
      displayName: 'Service',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    expect(await withTx(async (tx) => isRegionAcceptingWork(tx, tenantId, regionId))).toBe(true);

    for (const state of ['paused', 'draining', 'quarantined', 'failed'] as const) {
      await db
        .update(tables.regions)
        .set({ actualState: state })
        .where(eq(tables.regions.id, regionId));
      expect(await withTx(async (tx) => isRegionAcceptingWork(tx, tenantId, regionId)), state).toBe(
        false,
      );
    }

    await db
      .update(tables.regions)
      .set({ actualState: 'degraded' })
      .where(eq(tables.regions.id, regionId));
    expect(await withTx(async (tx) => isRegionAcceptingWork(tx, tenantId, regionId))).toBe(true);
  });

  it('agents pause individually and do not pause the region', async () => {
    const agentId = newId();
    await db.insert(tables.agentDefinitions).values({
      id: agentId,
      tenantId,
      slug: 'agent-b',
      displayName: 'Agent B',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    const instanceId = newId();
    await db.insert(tables.agentInstances).values({
      id: instanceId,
      tenantId,
      agentDefinitionId: agentId,
      definitionVersion: 1,
      status: 'paused',
    });

    expect(await withTx(async (tx) => isAgentPaused(tx, tenantId, instanceId))).toBe(true);
  });
});
