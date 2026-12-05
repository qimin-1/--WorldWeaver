/**
 * Node enrolment, heartbeat and revocation against real PostgreSQL (§31.3, §21).
 *
 * Stage-5 gate coverage: a node cannot enrol twice or with a bad token (impersonation), a revoked
 * node is refused even with a valid credential, offline detection needs sustained absence, and
 * declared capabilities are recorded separately from authorisation.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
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

import {
  declaredCapabilities,
  enrolNode,
  issueEnrolmentToken,
  markStaleNodesOffline,
  recordHeartbeat,
  resetEnrolments,
  revokeNode,
} from './enrolment.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('node enrolment and heartbeat (§21)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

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
    resetEnrolments();
  });

  async function enrol(slug = `node-${newId().slice(0, 8)}`) {
    const token = issueEnrolmentToken(tenantId);
    return withTransaction(pool, async (_tx, client) =>
      enrolNode(createTx(client), {
        token: token.token,
        slug,
        hostname: 'server-prod-01',
        os: 'linux',
        arch: 'amd64',
        agentVersion: '0.1.0',
        capabilities: [
          { name: 'server.metrics.read.v1', major: 1 },
          { name: 'server.service.status.v1', major: 1 },
        ],
      }),
    );
  }

  it('enrols a node with a one-time token and records its capabilities', async () => {
    const identity = await enrol();
    expect(identity.nodeId).toBeTruthy();
    expect(identity.credential.length).toBeGreaterThan(20);

    const rows = await db.select().from(tables.nodes).where(eq(tables.nodes.id, identity.nodeId));
    expect(rows[0]!.status).toBe('active');
    // Only the hash is stored, never the credential itself.
    expect(rows[0]!.credentialHash).not.toBe(identity.credential);
    expect(rows[0]!.credentialHash).toMatch(/^sha256:/);

    const declared = await withTransaction(pool, async (_tx, client) =>
      declaredCapabilities(createTx(client), tenantId, identity.nodeId),
    );
    expect([...declared].sort()).toEqual(['server.metrics.read.v1', 'server.service.status.v1']);
  });

  it('refuses a token that was already used (one-time enrolment)', async () => {
    const token = issueEnrolmentToken(tenantId);
    const input = {
      token: token.token,
      slug: `node-${newId().slice(0, 8)}`,
      hostname: 'h',
      os: 'linux',
      arch: 'amd64',
      agentVersion: '0.1.0',
      capabilities: [{ name: 'server.metrics.read.v1', major: 1 }],
    };

    await withTransaction(pool, async (_tx, client) => enrolNode(createTx(client), input));
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enrolNode(createTx(client), { ...input, slug: 'other' }),
      ),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
  });

  it('refuses an unknown or expired token', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enrolNode(createTx(client), {
          token: 'not-a-token',
          slug: 'n1',
          hostname: 'h',
          os: 'linux',
          arch: 'amd64',
          agentVersion: '0.1.0',
          capabilities: [{ name: 'server.metrics.read.v1', major: 1 }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });

    const expired = issueEnrolmentToken(tenantId, 1, Date.now() - 10_000);
    await expect(
      withTransaction(pool, async (_tx, client) =>
        enrolNode(createTx(client), {
          token: expired.token,
          slug: 'n2',
          hostname: 'h',
          os: 'linux',
          arch: 'amd64',
          agentVersion: '0.1.0',
          capabilities: [{ name: 'server.metrics.read.v1', major: 1 }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
  });

  it('refuses a duplicate slug', async () => {
    const slug = `dup-${newId().slice(0, 8)}`;
    await enrol(slug);
    await expect(enrol(slug)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('accepts a heartbeat with the right credential and returns authorised capabilities', async () => {
    const identity = await enrol();
    const now = new Date().toISOString();

    const result = await withTransaction(pool, async (_tx, client) =>
      recordHeartbeat(
        createTx(client),
        {
          nodeId: identity.nodeId,
          credential: identity.credential,
          occurredAt: now,
          receivedAt: now,
          summary: { cpuPercent: 10, loadAvg: [0.5, 0.4, 0.3] },
          bufferedEvents: 0,
          clockOffsetMs: 12,
        },
        { suspect: false, skewMs: 0, reasons: [] },
      ),
    );

    expect(result.accepted).toBe(true);
    expect(result.authorisedCapabilities).toHaveLength(2);

    // Counted inside this tenant only: test files run side by side, and another file may be
    // recording heartbeats of its own at this moment.
    const beats = await db
      .select()
      .from(tables.nodeHeartbeats)
      .where(eq(tables.nodeHeartbeats.tenantId, tenantId));
    expect(beats).toHaveLength(1);
  });

  it('refuses a heartbeat with a wrong credential (impersonation)', async () => {
    const identity = await enrol();
    const now = new Date().toISOString();

    await expect(
      withTransaction(pool, async (_tx, client) =>
        recordHeartbeat(
          createTx(client),
          {
            nodeId: identity.nodeId,
            credential: 'guessed-credential',
            occurredAt: now,
            receivedAt: now,
            summary: {},
          },
          { suspect: false, skewMs: 0, reasons: [] },
        ),
      ),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
  });

  it('refuses a revoked node before it even checks the credential (§30.4)', async () => {
    const identity = await enrol();
    await withTransaction(pool, async (_tx, client) =>
      revokeNode(createTx(client), tenantId, identity.nodeId, 'compromised'),
    );

    const now = new Date().toISOString();
    await expect(
      withTransaction(pool, async (_tx, client) =>
        recordHeartbeat(
          createTx(client),
          {
            nodeId: identity.nodeId,
            credential: identity.credential,
            occurredAt: now,
            receivedAt: now,
            summary: {},
          },
          { suspect: false, skewMs: 0, reasons: [] },
        ),
      ),
    ).rejects.toMatchObject({ code: 'NODE_REVOKED' });

    // The credential hash is cleared, so the old credential is useless even if the status changes.
    const rows = await db.select().from(tables.nodes).where(eq(tables.nodes.id, identity.nodeId));
    expect(rows[0]!.status).toBe('revoked');
    expect(rows[0]!.credentialHash).toBeNull();
  });

  it('marks a node offline only after sustained absence, not one missed beat', async () => {
    const identity = await enrol();
    const now = Date.now();
    const iso = new Date(now).toISOString();

    await withTransaction(pool, async (_tx, client) =>
      recordHeartbeat(
        createTx(client),
        {
          nodeId: identity.nodeId,
          credential: identity.credential,
          occurredAt: iso,
          receivedAt: iso,
          summary: {},
        },
        { suspect: false, skewMs: 0, reasons: [] },
      ),
    );

    // Within the tolerance window: still online.
    const early = await withTransaction(pool, async (_tx, client) =>
      markStaleNodesOffline(createTx(client), tenantId, 60_000, now + 30_000),
    );
    expect(early).not.toContain(identity.nodeId);

    // Past the window: offline.
    const late = await withTransaction(pool, async (_tx, client) =>
      markStaleNodesOffline(createTx(client), tenantId, 60_000, now + 120_000),
    );
    expect(late).toContain(identity.nodeId);
  });

  it('records a clock-suspect heartbeat without rejecting it', async () => {
    const identity = await enrol();
    const now = new Date().toISOString();

    const result = await withTransaction(pool, async (_tx, client) =>
      recordHeartbeat(
        createTx(client),
        {
          nodeId: identity.nodeId,
          credential: identity.credential,
          occurredAt: now,
          receivedAt: now,
          summary: {},
        },
        {
          suspect: true,
          skewMs: 7_200_000,
          reasons: ['occurred_in_future', 'skew_exceeds_tolerance'],
        },
      ),
    );

    // The node is still a valid node; the clock is the problem, and it is reported.
    expect(result.accepted).toBe(true);
    expect(result.clockSuspect).toBe(true);
  });
});
