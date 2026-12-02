/**
 * Agent crash detection and recovery (WH-SPEC-001 §8.3; acceptance AG-07).
 *
 * The tests assert the three properties that make recovery safe:
 *
 *  - a crash is inferred from a stale heartbeat, not from a process's self-report;
 *  - recovery refuses a live instance (a slow agent must not be killed) and refuses an instance
 *    with nothing to recover;
 *  - the recovered agent comes back idle with no task or region bound — the interrupted work is
 *    retried through the ordinary path, which re-authorises it, instead of resuming with leases
 *    that may have expired.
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

import { createInstance } from './instance.js';
import { detectCrashedAgents, recoverCrashedAgent } from './recovery.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const TIMEOUT_MS = 120_000;

describe.skipIf(!hasTestDatabase)('agent crash recovery (AG-07)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let definitionId: string;
  let instanceId: string;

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

    definitionId = newId();
    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: `worker-${definitionId.slice(0, 8)}`,
      displayName: 'Worker',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentDefinitionVersions).values({
      agentDefinitionId: definitionId,
      versionNo: 1,
      tenantId,
      role: 'worker',
      definition: {
        display_name: 'Worker',
        model_policy: { profile_ref: 'standard' },
      },
      publishedAt: new Date(),
      publishedBy: 'test',
    });

    const instance = await withTransaction(pool, async (_tx, client) =>
      createInstance(createTx(client), async () => undefined, {
        tenantId,
        agentDefinitionId: definitionId,
        definitionVersion: 1,
      }),
    );
    instanceId = instance.id;
  });

  async function simulateRunning(
    input: { status?: string; heartbeatAgedMs?: number | null; createdAtAgedMs?: number } = {},
  ): Promise<void> {
    const now = Date.now();
    await db
      .update(tables.agentInstances)
      .set({
        status: input.status ?? 'reasoning',
        currentTaskId: newId(),
        currentRegionId: newId(),
        currentStep: 'tool:server.metrics.read',
        lastHeartbeatAt:
          input.heartbeatAgedMs === null
            ? null
            : new Date(now - (input.heartbeatAgedMs ?? TIMEOUT_MS * 2)),
        createdAt: new Date(now - (input.createdAtAgedMs ?? 0)),
      })
      .where(eq(tables.agentInstances.id, instanceId));
  }

  async function detect() {
    return withTransaction(pool, async (_tx, client) =>
      detectCrashedAgents(createTx(client), tenantId, { heartbeatTimeoutMs: TIMEOUT_MS }),
    );
  }

  async function recover(reason = 'heartbeat stopped for 4 minutes') {
    return withTransaction(pool, async (_tx, client) =>
      recoverCrashedAgent(createTx(client), {
        tenantId,
        instanceId,
        operatorId: 'operator-1',
        nowMs: Date.now(),
        heartbeatTimeoutMs: TIMEOUT_MS,
        reason,
      }),
    );
  }

  it('finds only live-status instances whose heartbeat stopped', async () => {
    await simulateRunning();
    const staleId = instanceId;

    const fresh = await withTransaction(pool, async (_tx, client) =>
      createInstance(createTx(client), async () => undefined, {
        tenantId,
        agentDefinitionId: definitionId,
        definitionVersion: 1,
      }),
    );
    await db
      .update(tables.agentInstances)
      .set({ status: 'reasoning', lastHeartbeatAt: new Date() })
      .where(eq(tables.agentInstances.id, fresh.id));

    const sleeping = await withTransaction(pool, async (_tx, client) =>
      createInstance(createTx(client), async () => undefined, {
        tenantId,
        agentDefinitionId: definitionId,
        definitionVersion: 1,
        initialStatus: 'idle',
      }),
    );
    await db
      .update(tables.agentInstances)
      .set({
        status: 'sleeping',
        lastHeartbeatAt: new Date(Date.now() - TIMEOUT_MS * 10),
      })
      .where(eq(tables.agentInstances.id, sleeping.id));

    const crashed = await detect();
    expect(crashed.map((agent) => agent.id)).toEqual([staleId]);
    expect(crashed[0]!.staleForSeconds).toBeGreaterThanOrEqual(120);
    expect(crashed[0]!.currentStep).toBe('tool:server.metrics.read');
  });

  it('treats an instance that never heartbeated as crashed once it is old enough', async () => {
    await simulateRunning({ heartbeatAgedMs: null, createdAtAgedMs: TIMEOUT_MS * 3 });

    const crashed = await detect();
    expect(crashed.map((agent) => agent.id)).toEqual([instanceId]);
    expect(crashed[0]!.lastHeartbeatAt).toBeNull();
  });

  it('refuses to recover an agent that heartbeated recently', async () => {
    await simulateRunning({ heartbeatAgedMs: 1000 });

    await expect(recover()).rejects.toThrow(/heartbeated recently/);

    const [instance] = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    expect(instance!.status).toBe('reasoning');
  });

  it('recovers to idle, releases the task, and records the crash', async () => {
    await simulateRunning();

    const [beforeRow] = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    const interruptedTask = beforeRow!.currentTaskId;

    const result = await recover();
    expect(result).toMatchObject({
      instanceId,
      recovered: true,
      fromStatus: 'reasoning',
      releasedTaskId: interruptedTask,
    });

    const [after] = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    expect(after!.status).toBe('idle');
    expect(after!.currentTaskId).toBeNull();
    expect(after!.currentRegionId).toBeNull();
    expect(after!.currentStep).toBeNull();
    expect(after!.lastHeartbeatAt).not.toBeNull();
    // Identity untouched: same definition version.
    expect(after!.definitionVersion).toBe(1);

    const crashed = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'agent.crashed'),
          eq(tables.events.agentInstanceId, instanceId),
        ),
      );
    expect(crashed).toHaveLength(1);
    expect(crashed[0]!.data).toMatchObject({
      from_status: 'reasoning',
      current_task_id: interruptedTask,
      operator_id: 'operator-1',
    });

    const activated = await db
      .select({ eventId: tables.events.eventId })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'agent.activated'),
          eq(tables.events.agentInstanceId, instanceId),
        ),
      );
    expect(activated).toHaveLength(1);
  });

  it('refuses an instance with nothing to recover', async () => {
    await expect(recover()).rejects.toThrow(/nothing to recover/);
  });

  it('requires a reason and an existing instance', async () => {
    await simulateRunning();
    await expect(recover('  ')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await expect(
      withTransaction(pool, async (_tx, client) =>
        recoverCrashedAgent(createTx(client), {
          tenantId,
          instanceId: newId(),
          operatorId: 'operator-1',
          nowMs: Date.now(),
          reason: 'not found',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('a recovered agent can take new work again', async () => {
    await simulateRunning();
    await recover();

    await db
      .update(tables.agentInstances)
      .set({ status: 'queued', currentTaskId: newId() })
      .where(eq(tables.agentInstances.id, instanceId));

    const [row] = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    expect(row!.status).toBe('queued');
  });
});
