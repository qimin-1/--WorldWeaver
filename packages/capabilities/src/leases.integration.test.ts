/**
 * Lease integration tests against real PostgreSQL (§31.3, §30.6).
 *
 * These are the invariants the whole tool layer rests on, so they run against the real database
 * with real concurrency — not against a mock that would happily allow two holders:
 *
 *   C-01  two tasks race for one exclusive resource → exactly one wins;
 *   C-02  an expired holder that comes back is rejected by its fencing token;
 *   §30.6 no write lease outlives its resource claim;
 *   renewal after expiry is refused (the executor must stop side effects).
 *
 * Resource identity comes from a capability plus arguments; the tests vary the arguments rather
 * than passing pre-built strings, because that is the real contract.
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

import type { CapabilityDefinition } from './capability.js';
import {
  acquireLease,
  assertFencing,
  keyForCapability,
  leasesForAttempt,
  releaseLease,
  renewLease,
} from './leases.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const CAPABILITY: CapabilityDefinition = {
  name: 'server.service.restart.v1',
  version: 1,
  description: 'restart a service',
  input_schema_ref: 'schema:restart:1',
  output_schema_ref: 'schema:operation:1',
  read_only: false,
  side_effects: true,
  risk: 'R3',
  approval: 'human_required',
  lease_mode: 'exclusive',
  async: true,
  cancel_supported: true,
  supports_result_query: true,
  unknown_result_policy: 'reconcile_before_retry',
  timeout_seconds: 120,
  max_sensitivity: 'internal',
  resource_key_template: 'node:{node}:service:{service}',
};

/** The claim key for a node/service pair, derived the same way the lease code derives it. */
function keyOf(node: string, service: string): string {
  return keyForCapability({ capability: CAPABILITY, args: { node, service } });
}

function bindingOf(node: string, service: string) {
  return { capability: CAPABILITY, args: { node, service } };
}

describe.skipIf(!hasTestDatabase)('tool leases (§10.5, §30.6)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 8 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
  });

  function input(overrides: Partial<Parameters<typeof acquireLease>[1]> = {}) {
    return {
      tenantId,
      presenceSessionId: `ps-${newId()}`,
      taskAttemptId: `att-${newId()}`,
      capabilityId: `cap-${newId()}`,
      resource: bindingOf('n1', 'api'),
      mode: 'exclusive' as const,
      ttlMs: 60_000,
      ...overrides,
    };
  }

  it('grants one lease and one fencing token', async () => {
    const handle = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input()),
    );
    expect(handle.fencingToken).toBeGreaterThan(0);
    expect(handle.resourceKey).toBe(keyOf('n1', 'api'));
    expect(new Date(handle.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('refuses a key template with a missing argument instead of colliding silently', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        acquireLease(
          createTx(client),
          input({ resource: { capability: CAPABILITY, args: { node: 'n1' } } }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('C-01: two concurrent acquirers of one exclusive resource — exactly one wins', async () => {
    const target = keyOf('n1', 'exclusive');

    const results = await Promise.allSettled([
      withTransaction(pool, async (_tx, client) =>
        acquireLease(createTx(client), input({ resource: bindingOf('n1', 'exclusive') })),
      ),
      withTransaction(pool, async (_tx, client) =>
        acquireLease(createTx(client), input({ resource: bindingOf('n1', 'exclusive') })),
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const error = (rejected[0] as PromiseRejectedResult).reason as { code?: string };
    expect(error.code).toBe('TOOL_LEASE_CONFLICT');

    const claims = await db
      .select()
      .from(tables.exclusiveLeaseClaims)
      .where(
        and(
          eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
          eq(tables.exclusiveLeaseClaims.resourceKey, target),
        ),
      );
    expect(claims).toHaveLength(1);
  });

  it('allows two shared holders of the same resource', async () => {
    const [a, b] = await Promise.all([
      withTransaction(pool, async (_tx, client) =>
        acquireLease(createTx(client), input({ mode: 'shared' })),
      ),
      withTransaction(pool, async (_tx, client) =>
        acquireLease(createTx(client), input({ mode: 'shared' })),
      ),
    ]);
    expect(a.leaseId).not.toBe(b.leaseId);
    expect(a.fencingToken).not.toBe(b.fencingToken);

    // Shared leases are recorded but take no exclusive claim FOR THIS RESOURCE.
    const claims = await db
      .select()
      .from(tables.exclusiveLeaseClaims)
      .where(
        and(
          eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
          eq(tables.exclusiveLeaseClaims.resourceKey, keyOf('n1', 'api')),
        ),
      );
    expect(claims).toHaveLength(0);
  });

  it('C-02: an expired holder that returns is rejected by fencing', async () => {
    const target = keyOf('n1', 'revive');
    const base = Date.now();

    const held = await withTransaction(pool, async (_tx, client) =>
      acquireLease(
        createTx(client),
        input({ resource: bindingOf('n1', 'revive'), ttlMs: 1000, nowMs: base }),
      ),
    );

    const later = base + 5000;
    const takeover = await withTransaction(pool, async (_tx, client) =>
      acquireLease(
        createTx(client),
        input({ resource: bindingOf('n1', 'revive'), ttlMs: 60_000, nowMs: later }),
      ),
    );
    expect(takeover.fencingToken).toBeGreaterThan(held.fencingToken);

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertFencing(
          createTx(client),
          tenantId,
          target,
          { leaseId: held.leaseId, fencingToken: held.fencingToken },
          later + 1000,
        ),
      ),
    ).rejects.toMatchObject({ code: 'TOOL_LEASE_CONFLICT' });

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertFencing(
          createTx(client),
          tenantId,
          target,
          { leaseId: takeover.leaseId, fencingToken: takeover.fencingToken },
          later + 1000,
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it('refuses a write from a lease that expired even without a new holder', async () => {
    const target = keyOf('n1', 'expired');
    const base = Date.now();

    const held = await withTransaction(pool, async (_tx, client) =>
      acquireLease(
        createTx(client),
        input({ resource: bindingOf('n1', 'expired'), ttlMs: 1000, nowMs: base }),
      ),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertFencing(
          createTx(client),
          tenantId,
          target,
          { leaseId: held.leaseId, fencingToken: held.fencingToken },
          base + 2000,
        ),
      ),
    ).rejects.toMatchObject({ code: 'TOOL_LEASE_CONFLICT' });
  });

  it('refuses to renew an expired lease (the executor must stop)', async () => {
    const base = Date.now();
    const held = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input({ ttlMs: 1000, nowMs: base })),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        renewLease(
          createTx(client),
          tenantId,
          held.leaseId,
          held.fencingToken,
          60_000,
          base + 5000,
        ),
      ),
    ).rejects.toMatchObject({ code: 'TOOL_LEASE_CONFLICT' });
  });

  it('renews a live lease and extends its expiry', async () => {
    const base = Date.now();
    const held = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input({ ttlMs: 10_000, nowMs: base })),
    );

    const renewed = await withTransaction(pool, async (_tx, client) =>
      renewLease(createTx(client), tenantId, held.leaseId, held.fencingToken, 60_000, base + 5_000),
    );

    expect(new Date(renewed.expiresAt).getTime()).toBe(base + 65_000);
  });

  it('rejects a renewal that presents the wrong fencing token', async () => {
    const held = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input()),
    );
    await expect(
      withTransaction(pool, async (_tx, client) =>
        renewLease(createTx(client), tenantId, held.leaseId, held.fencingToken + 1, 10_000),
      ),
    ).rejects.toMatchObject({ code: 'TOOL_LEASE_CONFLICT' });
  });

  it('releasing frees the resource for the next holder', async () => {
    const first = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input()),
    );
    await withTransaction(pool, async (_tx, client) =>
      releaseLease(createTx(client), tenantId, first.leaseId),
    );

    const second = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input()),
    );
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
  });

  it('releasing twice is not an error', async () => {
    const held = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input()),
    );
    await withTransaction(pool, async (_tx, client) =>
      releaseLease(createTx(client), tenantId, held.leaseId),
    );
    await expect(
      withTransaction(pool, async (_tx, client) =>
        releaseLease(createTx(client), tenantId, held.leaseId),
      ),
    ).resolves.toBeUndefined();
  });

  it('lists only live leases for an attempt, so cleanup cannot miss one', async () => {
    const attemptId = `att-${newId()}`;
    const a = await withTransaction(pool, async (_tx, client) =>
      acquireLease(
        createTx(client),
        input({ taskAttemptId: attemptId, resource: bindingOf('n1', 'a') }),
      ),
    );
    await withTransaction(pool, async (_tx, client) =>
      acquireLease(
        createTx(client),
        input({ taskAttemptId: attemptId, resource: bindingOf('n1', 'b'), mode: 'shared' }),
      ),
    );
    await withTransaction(pool, async (_tx, client) =>
      releaseLease(createTx(client), tenantId, a.leaseId),
    );

    const live = await withTransaction(pool, async (_tx, client) =>
      leasesForAttempt(createTx(client), tenantId, attemptId),
    );
    expect(live).toHaveLength(1);
    expect(live[0]!.resourceKey).toBe(keyOf('n1', 'b'));
  });

  it('refuses an invalid ttl instead of creating an unexpirable lease', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        acquireLease(createTx(client), input({ ttlMs: 0 })),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('ignores another tenant when checking a resource claim', async () => {
    const otherTenant = `t-${newId()}`;

    await withTransaction(pool, async (_tx, client) => acquireLease(createTx(client), input()));
    // A different tenant may hold the same-named resource: claims are tenant-scoped.
    const other = await withTransaction(pool, async (_tx, client) =>
      acquireLease(createTx(client), input({ tenantId: otherTenant })),
    );
    expect(other.leaseId).toBeTruthy();

    await cleanTenant(db, otherTenant);
  });
});
