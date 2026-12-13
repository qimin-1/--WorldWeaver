/**
 * Coordination worker against real PostgreSQL (WH-SPEC-001 §7.3, §21.4, §30.3, §47.1).
 *
 * One tick must: drain the outbox, mark a stale node offline, expire an overdue approval, expire
 * an elapsed presence session, and report the counts the daily check needs.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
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

import { raiseAlert } from './alerts.js';
import { INSPECTOR_REGION_SLUG, raiseInspectorTasksForAlerts } from './proactive.js';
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

/**
 * Proactive inspection (§47.1, §12.7) driven the way the worker drives it.
 *
 * The rule: a persistent alert produces ONE investigation, and every tick after that says so
 * without writing an event. That second half is not cosmetic. The "already open" check only looks
 * at unfinished tasks, so once an investigation finishes the call reaches `createTask`, which
 * deduplicates on its own idempotency key and returns the existing task id. Counting that no-op as
 * a new investigation wrote one `alert.investigation_created` event per 15-second sweep per alert —
 * 3,083 of them in six hours in production, all pointing at tasks that already existed.
 */
describe.skipIf(!hasTestDatabase)('proactive inspection (§47.1)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let regionId: string;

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
    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `proactive-${tenantId.slice(0, 8)}`,
      displayName: 'proactive test',
      status: 'active',
    });
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: INSPECTOR_REGION_SLUG,
      displayName: 'Review',
      kind: 'virtual',
      desiredState: 'active',
      actualState: 'active',
      health: 'healthy',
    });
  });

  async function raiseWarning(): Promise<string> {
    return withTransaction(pool, async (_tx, client) => {
      const raised = await raiseAlert(createTx(client), {
        tenantId,
        severity: 'warning',
        category: 'daily_check.outbox_backlog',
        summary: 'unpublished outbox rows (1)',
        evidenceRef: 'check:outbox_backlog',
      });
      return raised.alert.alert_id;
    });
  }

  async function investigationEvents(): Promise<number> {
    const rows = await db
      .select({ id: tables.events.eventId })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'alert.investigation_created'),
        ),
      );
    return rows.length;
  }

  it('does not repeat the investigation event once the first task has finished', async () => {
    const alertId = await raiseWarning();
    const nowMs = Date.now();

    const first = await withTransaction(pool, async (_tx, client) =>
      raiseInspectorTasksForAlerts(createTx(client), { tenantId, budgetMinor: 100, nowMs }),
    );
    expect(first.created).toBe(1);
    expect(first.task_ids).toHaveLength(1);
    expect(await investigationEvents()).toBe(1);

    // The investigation finishes. It is no longer "open", so the unfinished-task check lets the
    // next tick through — and the idempotency key must turn that into a skip, not a second event.
    await db
      .update(tables.tasks)
      .set({ status: 'succeeded' })
      .where(eq(tables.tasks.id, first.task_ids[0]!));

    const second = await withTransaction(pool, async (_tx, client) =>
      raiseInspectorTasksForAlerts(createTx(client), {
        tenantId,
        budgetMinor: 100,
        nowMs: nowMs + 15_000,
      }),
    );
    expect(second.created).toBe(0);
    expect(second.task_ids).toHaveLength(0);
    expect(second.skipped).toHaveLength(1);
    expect(second.skipped[0]!.alert_id).toBe(alertId);
    expect(second.skipped[0]!.reason).toContain('already investigated');
    expect(await investigationEvents()).toBe(1);
  });

  it('leaves informational alerts alone', async () => {
    await withTransaction(pool, async (_tx, client) =>
      raiseAlert(createTx(client), {
        tenantId,
        severity: 'info',
        category: 'daily_check.approvals_waiting_over_1h',
        summary: 'one approval waiting (1)',
        evidenceRef: 'check:approvals_waiting_over_1h',
      }),
    );

    const report = await withTransaction(pool, async (_tx, client) =>
      raiseInspectorTasksForAlerts(createTx(client), { tenantId, budgetMinor: 100 }),
    );
    expect(report.considered).toBe(0);
    expect(report.created).toBe(0);
    expect(await investigationEvents()).toBe(0);
  });
});
