/**
 * Latest node metrics against real PostgreSQL (WH-SPEC-001 §21.4).
 *
 * The point under test is which heartbeat wins and how its age is reported: a node with several
 * heartbeats must show the newest, a node with none must be present and say so, and a node that
 * does not exist must simply not appear.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { newId } from '@world-harness/protocol';

import { latestNodeMetrics } from './metrics.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('latestNodeMetrics (§21.4)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let reporting: string;
  let silent: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
  });

  afterAll(async () => {
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    tenantId = newId();
    reporting = newId();
    silent = newId();

    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `metrics-${tenantId.slice(-8)}`,
      displayName: 'metrics test',
      status: 'active',
    });
    for (const [id, hostname] of [
      [reporting, 'node-a'],
      [silent, 'node-b'],
    ] as const) {
      await db.insert(tables.nodes).values({
        id,
        tenantId,
        // The random tail of the id: two ids minted in the same minute share their time prefix.
        slug: `slug-${id.slice(-8)}`,
        hostname,
        os: 'linux',
        arch: 'x86_64',
        agentVersion: '1.0.0',
        status: 'active',
        online: id === reporting,
      });
    }
  });

  async function beat(nodeId: string, ageSeconds: number, summary: Record<string, unknown>) {
    const at = new Date(Date.now() - ageSeconds * 1000);
    await db.insert(tables.nodeHeartbeats).values({
      id: newId(),
      tenantId,
      nodeId,
      occurredAt: at,
      receivedAt: at,
      summary,
    });
  }

  it('shows the newest heartbeat of each node with its age', async () => {
    await beat(reporting, 120, {
      cpuPercent: 91,
      memoryUsedBytes: 1,
      memoryTotalBytes: 8,
      diskUsedPercent: 10,
      diskTotalBytes: 100,
      diskAvailableBytes: 90,
      loadAvg: [9],
    });
    await beat(reporting, 10, {
      cpuPercent: 12,
      memoryUsedBytes: 2_000_000_000,
      memoryTotalBytes: 8_000_000_000,
      diskUsedPercent: 43.5,
      diskTotalBytes: 200_000_000_000,
      diskAvailableBytes: 113_000_000_000,
      loadAvg: [0.5, 0.4, 0.3],
    });

    const [only] = await latestNodeMetrics(db, tenantId, { nodeId: reporting });

    expect(only).toMatchObject({
      node_id: reporting,
      hostname: 'node-a',
      online: true,
      cpu_percent: 12,
      memory_used_bytes: 2_000_000_000,
      memory_total_bytes: 8_000_000_000,
      disk_used_percent: 43.5,
      disk_total_bytes: 200_000_000_000,
      disk_available_bytes: 113_000_000_000,
      load_avg: [0.5, 0.4, 0.3],
    });
    expect(only?.age_seconds).toBeGreaterThanOrEqual(10);
    expect(only?.age_seconds).toBeLessThan(20);
  });

  it('keeps a node that never reported, with its reading marked absent', async () => {
    const rows = await latestNodeMetrics(db, tenantId, { nodeId: silent });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      node_id: silent,
      online: false,
      observed_at: null,
      age_seconds: null,
      cpu_percent: null,
      memory_total_bytes: null,
      disk_total_bytes: null,
      disk_available_bytes: null,
      load_avg: null,
    });
  });

  it('returns nothing for a node that does not exist, and ignores malformed readings', async () => {
    expect(await latestNodeMetrics(db, tenantId, { nodeId: newId() })).toEqual([]);

    await beat(reporting, 5, { cpuPercent: 'high', memoryUsedBytes: 5, loadAvg: [1, 'x'] });
    const [row] = await latestNodeMetrics(db, tenantId);
    expect(row).toMatchObject({
      cpu_percent: null,
      memory_used_bytes: 5,
      load_avg: null,
      disk_used_percent: null,
    });
  });
});
