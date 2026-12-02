/**
 * Region drain and retirement integration tests against real PostgreSQL (§35.13, §49.15; RG-09).
 *
 * RG-09 asks for "drain, backup, revoke, history". This file covers drain/revoke/history end to
 * end; backup (export/import of the region bundle) is exercised by the continuity suite, and the
 * acceptance matrix cites both.
 *
 * What the tests hold the implementation to:
 *
 *  - once draining, no new agent can enter — the gate is `enterRegion`, not a UI flag;
 *  - retirement refuses while an agent is inside, a deployment is live, or a task has not reached
 *    a terminal state — a "retired" region with a live task would abandon its side effects;
 *  - a suspended session is already stopped, so it does not block retirement, and retirement
 *    revokes it rather than deleting it;
 *  - history survives: the region row, its versions, the task and the session rows all remain.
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

import { beginDrain, cancelDrain, completeDrain, drainStatus } from './drain.js';
import { enterRegion, suspendSessionsForTask } from './presence.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const REGION_CAPABILITIES = ['server.metrics.read.v1'];

describe.skipIf(!hasTestDatabase)('region drain and retirement (RG-09)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let regionId: string;
  let deploymentId: string;
  let taskId: string;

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
    deploymentId = newId();
    taskId = newId();

    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Service Region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    await db.insert(tables.regionVersions).values({
      regionId,
      versionNo: 1,
      tenantId,
      bundle: { slug: 'service-region', capabilities: REGION_CAPABILITIES },
    });
    await db.insert(tables.regionDeployments).values({
      id: deploymentId,
      tenantId,
      regionId,
      regionVersion: 1,
      runtimeKind: 'process',
      status: 'running',
      startedAt: new Date(),
    });
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'Work inside the region',
      goal: 'Produce one report',
      createdBy: 'operator-1',
      spec: {
        task_spec_version: 1,
        task_id: taskId,
        tenant_id: tenantId,
        title: 'Work inside the region',
        goal: 'Produce one report',
        created_by: 'operator-1',
        allowed_regions: [regionId],
        allowed_capabilities: REGION_CAPABILITIES,
        completion_criteria: ['a report exists'],
      },
      status: 'running',
      allowedRegions: [regionId],
      allowedCapabilities: REGION_CAPABILITIES,
    });
  });

  async function enter(): Promise<string> {
    return withTransaction(pool, async (_tx, client) =>
      enterRegion(createTx(client), {
        tenantId,
        regionId,
        agentInstanceId: `agent-${newId()}`,
        taskId,
        purpose: 'worker',
        requestedCapabilities: REGION_CAPABILITIES,
        regionCapabilities: REGION_CAPABILITIES,
        dataScope: { node_ids: ['n1'] },
        policyVersion: 1,
      }),
    ).then((session) => session.id);
  }

  async function startDrain(reason = 'region is being retired') {
    return withTransaction(pool, async (_tx, client) =>
      beginDrain(createTx(client), {
        tenantId,
        regionId,
        requestedBy: 'operator-1',
        reason,
        nowMs: Date.now(),
      }),
    );
  }

  async function finishDrain() {
    return withTransaction(pool, async (_tx, client) =>
      completeDrain(createTx(client), {
        tenantId,
        regionId,
        requestedBy: 'operator-1',
        nowMs: Date.now(),
      }),
    );
  }

  async function setTaskStatus(status: string): Promise<void> {
    await db.update(tables.tasks).set({ status }).where(eq(tables.tasks.id, taskId));
  }

  async function setDeploymentStatus(status: string): Promise<void> {
    await db
      .update(tables.regionDeployments)
      .set({ status })
      .where(eq(tables.regionDeployments.id, deploymentId));
  }

  async function report() {
    return withTransaction(pool, async (_tx, client) =>
      drainStatus(createTx(client), {
        tenantId,
        regionId,
        nowMs: Date.now(),
      }),
    );
  }

  it('stops admitting agents the moment the drain starts, exactly once', async () => {
    await startDrain('hardware is being returned');

    const [region] = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region!.actualState).toBe('draining');
    expect(region!.desiredState).toBe('paused');

    // A second begin is a no-op, not a second event.
    const second = await startDrain('again');
    expect(second).toEqual({ changed: false, state: 'draining' });

    const events = await db
      .select({ id: tables.events.eventId })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'region.drain_started'),
        ),
      );
    expect(events).toHaveLength(1);

    // The real gate: a new agent cannot enter. This is what "no new work" means.
    await expect(enter()).rejects.toMatchObject({ code: 'REGION_NOT_ACTIVE' });
  });

  it('reports what is still inside and refuses to retire over it', async () => {
    await enter();
    await startDrain();

    const before = await report();
    expect(before).toMatchObject({
      state: 'draining',
      active_sessions: 1,
      suspended_sessions: 0,
      live_deployments: 1,
      open_tasks: 1,
      drained: false,
    });
    expect(before.open_task_ids).toEqual([taskId]);

    await expect(finishDrain()).rejects.toThrow(/agents are still inside/);
  });

  it('lets a suspended session through, revokes it, and keeps every row for history', async () => {
    const sessionId = await enter();
    await startDrain();

    await withTransaction(pool, async (_tx, client) =>
      suspendSessionsForTask(createTx(client), tenantId, taskId, 'task cancel requested'),
    );
    await setTaskStatus('cancelled');

    const suspended = await report();
    expect(suspended).toMatchObject({
      active_sessions: 0,
      suspended_sessions: 1,
      live_deployments: 1,
      open_tasks: 0,
    });

    // A live deployment still blocks retirement.
    await expect(finishDrain()).rejects.toThrow(/deployments are still live/);

    await setDeploymentStatus('draining');
    const retired = await finishDrain();
    expect(retired).toMatchObject({
      state: 'retired',
      active_sessions: 0,
      suspended_sessions: 0,
      live_deployments: 0,
      open_tasks: 0,
      drained: true,
    });

    const [region] = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region!.actualState).toBe('retired');
    expect(region!.desiredState).toBe('retired');

    const [session] = await db
      .select()
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, sessionId));
    expect(session!.status).toBe('revoked');
    expect(session!.revocationReason).toBe('region retired');
    expect(session!.closedAt).not.toBeNull();

    const [deployment] = await db
      .select()
      .from(tables.regionDeployments)
      .where(eq(tables.regionDeployments.id, deploymentId));
    expect(deployment!.status).toBe('stopped');
    expect(deployment!.stoppedAt).not.toBeNull();

    // History: the task row, the version row and the region row all remain.
    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(task!.status).toBe('cancelled');
    const versions = await db
      .select({ versionNo: tables.regionVersions.versionNo })
      .from(tables.regionVersions)
      .where(eq(tables.regionVersions.regionId, regionId));
    expect(versions).toHaveLength(1);

    const retiredEvents = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(eq(tables.events.tenantId, tenantId), eq(tables.events.eventType, 'region.retired')),
      );
    expect(retiredEvents).toHaveLength(1);
    expect(retiredEvents[0]!.data).toMatchObject({ revoked_sessions: 1, stopped_deployments: 1 });
  });

  it('refuses to retire while a task has not reached a terminal state', async () => {
    await enter();
    await startDrain();

    // The session is stopped, but the task is not: its last provider call may still be open.
    await withTransaction(pool, async (_tx, client) =>
      suspendSessionsForTask(createTx(client), tenantId, taskId, 'task cancel requested'),
    );
    await setDeploymentStatus('draining');

    await expect(finishDrain()).rejects.toThrow(/terminal state/);

    const [region] = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region!.actualState).toBe('draining');
  });

  it('reopens a region when the drain was a mistake', async () => {
    await startDrain('wrong region');

    const reopened = await withTransaction(pool, async (_tx, client) =>
      cancelDrain(createTx(client), {
        tenantId,
        regionId,
        requestedBy: 'operator-1',
        reason: 'selected the wrong region',
        nowMs: Date.now(),
      }),
    );
    expect(reopened).toEqual({ state: 'active' });

    await expect(enter()).resolves.toBeTruthy();

    await expect(
      withTransaction(pool, async (_tx, client) =>
        cancelDrain(createTx(client), {
          tenantId,
          regionId,
          requestedBy: 'operator-1',
          reason: 'nothing to cancel',
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toThrow(/not draining/);
  });

  it('refuses malformed drain commands instead of guessing', async () => {
    await expect(startDrain('')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await expect(
      withTransaction(pool, async (_tx, client) =>
        completeDrain(createTx(client), {
          tenantId,
          regionId,
          requestedBy: 'operator-1',
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toThrow(/not draining/);

    await withTransaction(pool, async (_tx, client) =>
      beginDrain(createTx(client), {
        tenantId,
        regionId,
        requestedBy: 'operator-1',
        reason: 'retire',
        nowMs: Date.now(),
      }),
    );
    // Nothing is inside (no session) and the deployment already began its own drain.
    await setDeploymentStatus('draining');
    await withTransaction(pool, async (_tx, client) =>
      completeDrain(createTx(client), {
        tenantId,
        regionId,
        requestedBy: 'operator-1',
        nowMs: Date.now(),
      }),
    );
    await expect(startDrain('again')).rejects.toThrow(/already retired/);
  });

  it('refuses to report on an unknown region', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        drainStatus(createTx(client), { tenantId, regionId: newId(), nowMs: Date.now() }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});
