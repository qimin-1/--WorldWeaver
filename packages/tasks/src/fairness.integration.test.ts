import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { newId } from '@world-harness/protocol';

import { nextQueuedTaskId } from './execution.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('queue ageing (§10.6, C-05)', () => {
  let pool: Pool;
  let db: Db;
  const tenantId = newId();

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 2 });
    db = createDb(pool);
    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `fairness-${tenantId.slice(-8)}`,
      displayName: 'Fairness test',
      status: 'active',
    });
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  it('lets an old low-priority task outrank a fresh higher-priority task', async () => {
    const nowMs = Date.now();
    const oldLow = newId(nowMs - 1_000);
    const freshHigh = newId(nowMs);
    await db.insert(tables.tasks).values([
      {
        id: oldLow,
        tenantId,
        title: 'old low priority',
        goal: 'age',
        createdBy: 'test',
        spec: {},
        status: 'queued',
        priority: 0,
        queuedAt: new Date(nowMs - 21 * 60_000),
        createdAt: new Date(nowMs - 21 * 60_000),
      },
      {
        id: freshHigh,
        tenantId,
        title: 'fresh high priority',
        goal: 'age',
        createdBy: 'test',
        spec: {},
        status: 'queued',
        priority: 2,
        queuedAt: new Date(nowMs),
        createdAt: new Date(nowMs),
      },
    ]);
    const selected = await db.transaction(async (tx) => nextQueuedTaskId(tx, { tenantId, nowMs }));
    expect(selected).toBe(oldLow);
  });
});
