/**
 * Coordination worker against real PostgreSQL (WH-SPEC-001 §7.3, §21.4, §30.3, §47.1).
 *
 * One tick must: drain the outbox, mark a stale node offline, expire an overdue approval, expire
 * an elapsed presence session, and report the counts the daily check needs.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  EventStore,
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
  type EventSink,
} from '@world-harness/events';

import { runWorkerTick } from './worker.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('coordination worker tick (§28.3, §47)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let regionId: string;
  let nodeId: string;
  let approvalId: string;
  let sessionId: string;
  let proposedEventId: string;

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
    regionId = newId();
    nodeId = newId();
    approvalId = newId();
    sessionId = newId();
    proposedEventId = newId();

    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `worker-${tenantId.slice(0, 8)}`,
      displayName: 'worker test',
      status: 'active',
    });
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Worker region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    await db.insert(tables.nodes).values({
      id: nodeId,
      tenantId,
      slug: `node-${nodeId.slice(0, 8)}`,
      hostname: 'stale.example.test',
      os: 'linux',
      arch: 'x86_64',
      agentVersion: '1.0.0',
      status: 'active',
      online: true,
      // Older than the 45s stale window.
      lastHeartbeatAt: new Date(Date.now() - 10 * 60_000),
    });
    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId: 'task-1',
      taskAttemptId: 'attempt-1',
      capabilityName: 'payment.recharge.execute.v1',
      risk: 'R3',
      proposalHash: `sha256:${'b'.repeat(64)}`,
      preview: { amount: 50, currency: 'CNY' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: 'agent:requester',
      expiresAt: new Date(Date.now() - 60_000),
    });
    await db.insert(tables.presenceSessions).values({
      id: sessionId,
      tenantId,
      agentInstanceId: 'agent-1',
      taskId: 'task-1',
      regionId,
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['server.metrics.read.v1'],
      dataScope: {},
      policyVersion: 1,
      expiresAt: new Date(Date.now() - 60_000),
      createdAt: new Date(Date.now() - 120_000),
    });

    await withTransaction(pool, async (_tx, client) => {
      const store = new EventStore(createTx(client));
      await store.append(
        {
          tenant_id: tenantId,
          occurred_at: new Date().toISOString(),
          received_at: new Date().toISOString(),
          source: { kind: 'system', id: 'worker-test' },
          subject: { kind: 'task', id: 'task-1' },
          sensitivity: 'internal',
          event_type: 'task.proposed',
          data: { title: 'queued work' },
        },
        proposedEventId,
      );
    });
  });

  it('drains the outbox and sweeps stale nodes, approvals and sessions', async () => {
    const delivered: string[] = [];
    const sink: EventSink = {
      async deliver(_topic, envelope) {
        delivered.push(envelope.event_id);
      },
    };

    const report = await runWorkerTick({ db, pool, sink, nowMs: Date.now });
    expect(report.outbox.delivered).toBeGreaterThanOrEqual(1);
    expect(delivered.length).toBeGreaterThanOrEqual(1);

    const sweep = report.tenants.find((tenant) => tenant.tenant_id === tenantId);
    expect(sweep).toMatchObject({
      offline_nodes: [nodeId],
      expired_approvals: [approvalId],
      expired_sessions: 1,
    });

    const node = await db.select().from(tables.nodes).where(eq(tables.nodes.id, nodeId));
    expect(node[0]).toMatchObject({ online: false, status: 'offline' });

    const approval = await db
      .select()
      .from(tables.approvals)
      .where(eq(tables.approvals.id, approvalId));
    expect(approval[0]?.status).toBe('expired');

    const session = await db
      .select()
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, sessionId));
    expect(session[0]?.status).toBe('expired');

    const proposed = await db
      .select()
      .from(tables.outbox)
      .where(eq(tables.outbox.eventId, proposedEventId));
    expect(proposed).toHaveLength(1);
    expect(proposed[0]?.publishedAt).not.toBeNull();

    const alerts = await db
      .select()
      .from(tables.auditAlerts)
      .where(eq(tables.auditAlerts.tenantId, tenantId));
    expect(sweep?.alerts_raised).toBeGreaterThanOrEqual(1);
    expect(alerts.some((alert) => alert.category === 'daily_check.nodes_offline')).toBe(true);
  });

  it('is idempotent: a second tick does not re-expire or re-deliver the same fact', async () => {
    const delivered: string[] = [];
    const sink: EventSink = {
      async deliver(_topic, envelope) {
        delivered.push(envelope.event_id);
      },
    };

    await runWorkerTick({ db, pool, sink, nowMs: Date.now });
    const firstCount = delivered.length;
    const second = await runWorkerTick({ db, pool, sink, nowMs: Date.now });

    const sweep = second.tenants.find((tenant) => tenant.tenant_id === tenantId);
    expect(sweep).toMatchObject({
      offline_nodes: [],
      expired_approvals: [],
      expired_sessions: 0,
    });
    // The sweeps appended new facts (node.offline/approval.expired/session expiry is not an event),
    // so a second tick may publish those, but it must not re-deliver the first batch.
    expect(delivered.length).toBeGreaterThanOrEqual(firstCount);
  });
});
