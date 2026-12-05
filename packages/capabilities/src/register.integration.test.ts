/**
 * The built-in catalogue against real PostgreSQL (WH-SPEC-001 §11.1).
 *
 * The catalogue is code, not operator data: a description improved in this package has to reach a
 * tenant whose rows were seeded by an older build. Otherwise a manager keeps writing completion
 * criteria against a tool description that no longer matches what the provider returns.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { newId } from '@world-harness/protocol';

import { BUILTIN_CAPABILITIES, seedBuiltinCapabilities } from './register.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('seedBuiltinCapabilities (§11.1)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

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
    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `capabilities-${tenantId.slice(-8)}`,
      displayName: 'capability seed test',
      status: 'active',
    });
  });

  it('seeds every built-in capability once', async () => {
    expect(await seedBuiltinCapabilities(db, tenantId)).toBe(BUILTIN_CAPABILITIES.length);
    const rows = await db
      .select()
      .from(tables.capabilities)
      .where(eq(tables.capabilities.tenantId, tenantId));
    expect(rows).toHaveLength(BUILTIN_CAPABILITIES.length);
  });

  it('updates a description seeded by an older build, without creating a second row', async () => {
    await seedBuiltinCapabilities(db, tenantId);
    await db
      .update(tables.capabilities)
      .set({ description: 'Read server resource metrics' })
      .where(
        and(
          eq(tables.capabilities.tenantId, tenantId),
          eq(tables.capabilities.name, 'server.metrics.read.v1'),
        ),
      );

    await seedBuiltinCapabilities(db, tenantId);

    const rows = await db
      .select()
      .from(tables.capabilities)
      .where(
        and(
          eq(tables.capabilities.tenantId, tenantId),
          eq(tables.capabilities.name, 'server.metrics.read.v1'),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.description).toContain('memory_total_bytes');
    expect(rows[0]?.description).toContain('disk_available_bytes');
  });
});
