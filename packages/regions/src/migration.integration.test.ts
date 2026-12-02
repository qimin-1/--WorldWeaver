/**
 * Region migration state machine against real PostgreSQL (WH-SPEC-001 §30.5, §39.2).
 *
 * The tests hold four promises:
 *   1. a live region cannot be copied without declaring read-only transfer;
 *   2. stages cannot be skipped, and a failed run records why;
 *   3. a second run cannot start while one is active (database-enforced, not just a pre-check);
 *   4. the region's `actual_state` follows the run and returns to its previous state on success.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { desc, eq } from 'drizzle-orm';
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

import { advanceMigration, getMigration, listMigrations, requestMigration } from './migration.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('region migration (§30.5)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let regionId: string;
  let sourceNodeId: string;
  let targetNodeId: string;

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
    sourceNodeId = newId();
    targetNodeId = newId();

    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Movable service',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });

    for (const [id, slug, status] of [
      [sourceNodeId, 'node-source', 'active'],
      [targetNodeId, 'node-target', 'active'],
    ] as const) {
      await db.insert(tables.nodes).values({
        id,
        tenantId,
        slug,
        hostname: `${slug}.example.test`,
        os: 'linux',
        arch: 'x86_64',
        agentVersion: '1.0.0',
        status,
        online: status === 'active',
        lastHeartbeatAt: new Date(),
      });
    }
  });

  function plan(readOnly = true) {
    return {
      maintenance_window: '2026-12-03T02:00:00Z/2026-12-03T03:00:00Z',
      data_plan: 'snapshot, transfer, verify counts, then cut over',
      read_only_during_transfer: readOnly,
    };
  }

  async function request(readOnly = true) {
    return withTransaction(pool, async (_tx, client) =>
      requestMigration(createTx(client), {
        tenantId,
        regionId,
        fromNodeId: sourceNodeId,
        toNodeId: targetNodeId,
        plan: plan(readOnly),
        requestedBy: 'user-owner',
        reason: 'hardware maintenance',
      }),
    );
  }

  async function advance(
    migrationId: string,
    toStage: Parameters<typeof advanceMigration>[1]['toStage'],
    failureReason?: string,
  ) {
    return withTransaction(pool, async (_tx, client) =>
      advanceMigration(createTx(client), {
        tenantId,
        migrationId,
        toStage,
        actor: 'user-owner',
        ...(failureReason === undefined ? {} : { failureReason }),
      }),
    );
  }

  async function eventTypes(): Promise<string[]> {
    const rows = await db
      .select({ eventType: tables.events.eventType })
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId))
      .orderBy(desc(tables.events.globalSeq));
    return rows.map((row) => row.eventType);
  }

  it('refuses to copy a live region without declaring read-only transfer', async () => {
    await expect(request(false)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const created = await request(true);
    expect(created.stage).toBe('requested');
    expect(created.plan.read_only_during_transfer).toBe(true);
    expect(created.plan.previous_region_state).toBe('active');
  });

  it('refuses a target node that is offline or not enrolled', async () => {
    await db
      .update(tables.nodes)
      .set({ status: 'offline', online: false })
      .where(eq(tables.nodes.id, targetNodeId));

    await expect(request()).rejects.toMatchObject({ code: 'NODE_OFFLINE' });
  });

  it('refuses to skip a stage', async () => {
    const created = await request();
    await expect(advance(created.migration_id, 'snapshotting')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });

    const still = await getMigration(db, tenantId, created.migration_id);
    expect(still?.stage).toBe('requested');
  });

  it('runs requested → … → completed and restores the previous region state', async () => {
    const created = await request();
    const stages = [
      'validating',
      'snapshotting',
      'draining',
      'transferring',
      'restoring',
      'verifying',
      'cutover',
      'completed',
    ] as const;

    for (const stage of stages) {
      const view = await advance(created.migration_id, stage);
      expect(view.stage).toBe(stage);
    }

    const final = await getMigration(db, tenantId, created.migration_id);
    expect(final?.stage).toBe('completed');
    expect(final?.completed_at).not.toBeNull();

    const region = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region[0]?.actualState).toBe('active');

    const types = await eventTypes();
    expect(types).toEqual(
      expect.arrayContaining([
        'region.migration_requested',
        'region.migration_stage_changed',
        'region.migration_started',
        'region.migration_completed',
      ]),
    );
  });

  it('refuses a second active migration for the same region', async () => {
    await request();
    await expect(request()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('records failure and moves the region to paused', async () => {
    const created = await request();
    await advance(created.migration_id, 'validating');
    const view = await advance(
      created.migration_id,
      'manual_recovery',
      'snapshot integrity check failed',
    );
    expect(view.stage).toBe('manual_recovery');
    expect(view.failure_reason).toBe('snapshot integrity check failed');

    const region = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region[0]?.actualState).toBe('paused');

    const types = await eventTypes();
    expect(types).toContain('region.migration_failed');
  });

  it('cancels before validation and releases the region for a later run', async () => {
    const created = await request();
    const cancelled = await advance(created.migration_id, 'cancelled');
    expect(cancelled.stage).toBe('cancelled');

    const second = await request();
    expect(second.stage).toBe('requested');

    const history = await listMigrations(db, tenantId, regionId);
    expect(history).toHaveLength(2);
  });

  it('keeps migrations tenant-scoped', async () => {
    const created = await request();
    expect(await getMigration(db, `other-${newId()}`, created.migration_id)).toBeNull();
  });
});
