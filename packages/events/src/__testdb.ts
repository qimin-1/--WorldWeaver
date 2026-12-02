/**
 * Test database harness (WH-SPEC-001 §31.3: integration tests must use a REAL PostgreSQL).
 *
 * Why real and not a mock: the invariants this system depends on are database constraints —
 * partial unique indexes, row locks, transaction isolation. An in-memory substitute would
 * pass while the production schema allowed a double lease.
 *
 * Isolation between parallel test files: each file gets a unique `tenant_id` and every test
 * deletes only ITS OWN rows via `cleanTenant` (typed builder, no SQL strings). An earlier
 * version truncated whole tables, which made two integration files running concurrently
 * destroy each other's fixtures — the kind of interference that shows up as random failures
 * and is then "fixed" with retries. Scoping cleanup by tenant keeps parallelism safe.
 *
 * The connection string comes from `WH_TEST_DATABASE_URL` (§17.5.2: configuration from the
 * environment, never a literal). If it is absent the suite SKIPS with a clear reason rather
 * than silently passing.
 */

import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach } from 'vitest';

import { createDb, type Db } from './db.js';
import { cleanTenant } from './test-cleanup.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;

export const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

export interface TestDb {
  readonly pool: Pool;
  readonly db: Db;
  /** A unique tenant id for the current test file, so parallel files never collide. */
  readonly tenantId: string;
}

let pool: Pool | undefined;
let db: Db | undefined;
const tenantId = `test-${randomUUID()}`;

/**
 * Register before/after hooks for a suite that needs a database.
 *
 * Fails loudly when the schema is missing: an unmigrated database is a real problem, not
 * something to paper over with a skip.
 */
export function useTestDatabase(): void {
  beforeAll(async () => {
    if (!hasTestDatabase) return;
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    const check = await pool.query<{ table_count: string }>(
      "select count(*)::text as table_count from information_schema.tables where table_schema='public'",
    );
    if (Number(check.rows[0]?.table_count ?? 0) === 0) {
      throw new Error(
        'test database has no tables — run the migration first (pnpm db:migrate against WH_TEST_DATABASE_URL)',
      );
    }
    db = createDb(pool);
  });

  beforeEach(async () => {
    if (!hasTestDatabase || db === undefined) return;
    await cleanTenant(db, tenantId);
  });

  afterAll(async () => {
    if (pool !== undefined && db !== undefined) {
      await cleanTenant(db, tenantId);
      await pool.end();
      pool = undefined;
      db = undefined;
    }
  });
}

/** The bound harness for the current test file; throws if the hooks were not registered. */
export function testDb(): TestDb {
  if (pool === undefined || db === undefined) {
    throw new Error(
      'testDb() called without a database: register useTestDatabase() and set WH_TEST_DATABASE_URL',
    );
  }
  return { pool, db, tenantId };
}
