/**
 * Vitest global setup (WH-SPEC-001 §31.3).
 *
 * Runs ONCE before the whole suite. Two responsibilities:
 *
 *  1. refuse to run against an unmigrated database (a missing schema is a real failure, not
 *     something to skip);
 *  2. clear every row from the tables this suite owns.
 *
 * (2) is what makes runs reproducible: each test file uses a fresh random tenant id, so without
 * a global reset the rows from yesterday's run — whose tenant ids no longer exist — would still
 * be visible to any assertion that scans a table.
 *
 * It writes nothing outside the test database and needs no credentials beyond
 * `WH_TEST_DATABASE_URL`.
 */

import { Pool } from 'pg';

import { createDb } from '../packages/events/src/db.js';
import { resetAllTables } from '../packages/events/src/test-cleanup.js';

export default async function setup(): Promise<void> {
  const url = process.env.WH_TEST_DATABASE_URL;
  if (url === undefined || url.length === 0) {
    // Integration tests skip themselves; nothing to clean.
    return;
  }

  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const check = await pool.query<{ n: number }>(
      "select count(*)::int as n from information_schema.tables where table_schema='public'",
    );
    if ((check.rows[0]?.n ?? 0) === 0) {
      throw new Error(
        'test database has no tables — run the migration first (pnpm db:migrate against WH_TEST_DATABASE_URL)',
      );
    }

    await resetAllTables(createDb(pool));
  } finally {
    await pool.end();
  }
}
