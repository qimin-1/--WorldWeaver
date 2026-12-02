/**
 * Task cancellation integration tests against real PostgreSQL (§30.4, §47.10; acceptance TK-03/TK-04).
 *
 * The two cases the spec separates and this file keeps separate:
 *
 *  - **TK-03 — cancel a queued task.** Nothing ran, so the row is cancelled outright, the event
 *    records the reason, and the scheduler's dispatch gate refuses it even if a worker picked the
 *    queue entry up a moment later.
 *  - **TK-04 — cancel a running task.** The row moves to `cancel_requested`, its presence sessions
 *    are suspended so no new tool call starts, and only the executor's acknowledgement decides
 *    between `cancelled` and `result_unknown`. Acknowledge without evidence of a clean stop is
 *    `result_unknown`, which forces reconciliation instead of hiding a side effect.
 *
 * The `suspendSessions` port is exercised with the same UPDATE the regions package performs
 * (`suspendSessionsForTask`), so the coupling under test is the real one, not a stub that returns
 * a number.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { TASK_EVENTS, newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';

import {
  acknowledgeCancel,
  assertDispatchable,
  cancelTasksInStatuses,
  pendingCancellations,
  requestCancel,
  type CancelDeps,
} from './cancel.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('task cancellation (§30.4, TK-03/TK-04)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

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
  });

  async function insertTask(status: string): Promise<string> {
    const id = newId();
    await db.insert(tables.tasks).values({
      id,
      tenantId,
      title: 'Demonstrate cancellation',
      goal: 'Stop the task and record why',
      createdBy: 'operator-1',
      spec: {
        task_spec_version: 1,
        task_id: id,
        tenant_id: tenantId,
        title: 'Demonstrate cancellation',
        goal: 'Stop the task and record why',
        created_by: 'operator-1',
        allowed_regions: [],
        allowed_capabilities: [],
        completion_criteria: ['the task stops and the reason is recorded'],
      },
      status,
      allowedRegions: [],
      allowedCapabilities: [],
    });
    return id;
  }

  async function insertSession(taskId: string, regionId = newId()): Promise<string> {
    const id = newId();
    await db.insert(tables.presenceSessions).values({
      id,
      tenantId,
      agentInstanceId: `agent-${newId()}`,
      taskId,
      regionId,
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['server.metrics.read.v1'],
      dataScope: { node_ids: ['n1'] },
      policyVersion: 1,
      expiresAt: new Date(Date.now() + 60_000),
    });
    return id;
  }

  function sessionPort(tx: ReturnType<typeof createTx>, nowMs: number): CancelDeps {
    // The same statement as `suspendSessionsForTask` in @world-harness/regions.
    return {
      suspendSessions: async (taskId) => {
        const rows = await tx
          .update(tables.presenceSessions)
          .set({
            status: 'suspended',
            revocationReason: 'task cancel requested',
            updatedAt: new Date(nowMs),
          })
          .where(
            and(
              eq(tables.presenceSessions.tenantId, tenantId),
              eq(tables.presenceSessions.taskId, taskId),
              eq(tables.presenceSessions.status, 'active'),
            ),
          )
          .returning({ id: tables.presenceSessions.id });
        return rows.length;
      },
    };
  }

  async function cancelTask(taskId: string, reason = 'operator changed their mind') {
    const nowMs = Date.now();
    return withTransaction(pool, async (_tx, client) => {
      const tx = createTx(client);
      const outcome = await requestCancel(tx, sessionPort(tx, nowMs), {
        tenantId,
        taskId,
        requestedBy: 'operator-1',
        reason,
        nowMs,
      });
      return outcome;
    });
  }

  async function eventsFor(taskId: string, eventType: string) {
    return db
      .select({ data: tables.events.data, eventType: tables.events.eventType })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.taskId, taskId),
          eq(tables.events.eventType, eventType),
        ),
      );
  }

  it('cancels a queued task outright and records the reason (TK-03)', async () => {
    const taskId = await insertTask('queued');

    const outcome = await cancelTask(taskId, 'queued by mistake');

    expect(outcome).toEqual({ status: 'cancelled', immediate: true });

    const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(row!.status).toBe('cancelled');
    expect(row!.finishedAt).not.toBeNull();

    const cancelled = await eventsFor(taskId, TASK_EVENTS.cancelled);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.data).toMatchObject({
      from: 'queued',
      reason: 'queued by mistake',
      requested_by: 'operator-1',
    });
  });

  it('cancels every not-yet-executing status immediately', async () => {
    for (const status of [
      'draft',
      'proposed',
      'awaiting_approval',
      'retry_wait',
      'waiting_input',
      'blocked',
    ]) {
      const taskId = await insertTask(status);
      const outcome = await cancelTask(taskId);
      expect(outcome, status).toEqual({ status: 'cancelled', immediate: true });

      const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
      expect(row!.status, status).toBe('cancelled');
    }
  });

  it('asks a running task to stop, suspends its sessions, and does not claim it stopped (TK-04)', async () => {
    const taskId = await insertTask('running');
    const sessionA = await insertSession(taskId);
    const sessionB = await insertSession(taskId);

    const outcome = await cancelTask(taskId, 'user pressed stop');

    expect(outcome).toEqual({ status: 'cancel_requested', already_requested: false });

    const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(row!.status).toBe('cancel_requested');
    // A cancel request is not an outcome: the row is not finished yet.
    expect(row!.finishedAt).toBeNull();

    const sessions = await db
      .select({ id: tables.presenceSessions.id, status: tables.presenceSessions.status })
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.taskId, taskId));
    expect(sessions.map((s) => s.status)).toEqual(['suspended', 'suspended']);
    expect(sessions.map((s) => s.id).sort()).toEqual([sessionA, sessionB].sort());

    const requested = await eventsFor(taskId, TASK_EVENTS.cancelRequested);
    expect(requested).toHaveLength(1);
    expect(requested[0]!.data).toMatchObject({ from: 'running', requested_by: 'operator-1' });

    const suspended = await eventsFor(taskId, 'region.session_suspended');
    expect(suspended).toHaveLength(1);
    expect(suspended[0]!.data).toMatchObject({ sessions: 2 });
  });

  it('records one cancel request when the operator presses stop twice', async () => {
    const taskId = await insertTask('running');
    await insertSession(taskId);

    await cancelTask(taskId);
    const second = await cancelTask(taskId);

    expect(second).toEqual({ status: 'cancel_requested', already_requested: true });
    expect(await eventsFor(taskId, TASK_EVENTS.cancelRequested)).toHaveLength(1);
  });

  it('acknowledges a stop with cancelled once the executor confirms nothing is in flight', async () => {
    const taskId = await insertTask('waiting_tool');
    const nowMs = Date.now();

    await cancelTask(taskId);

    const ack = await withTransaction(pool, async (_tx, client) =>
      acknowledgeCancel(createTx(client), {
        tenantId,
        taskId,
        acknowledgedBy: 'executor-1',
        outcome: { status: 'cancelled' },
        nowMs,
        detail: 'the tool call was rejected before it reached the provider',
      }),
    );
    expect(ack).toEqual({ status: 'cancelled' });

    const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(row!.status).toBe('cancelled');
    expect(row!.finishedAt).not.toBeNull();
    expect(await eventsFor(taskId, TASK_EVENTS.cancelled)).toHaveLength(1);
  });

  it('records result_unknown when the in-flight call may have had an effect', async () => {
    const taskId = await insertTask('running');
    const nowMs = Date.now();

    await cancelTask(taskId);

    const ack = await withTransaction(pool, async (_tx, client) =>
      acknowledgeCancel(createTx(client), {
        tenantId,
        taskId,
        acknowledgedBy: 'executor-1',
        outcome: { status: 'result_unknown', externalOperationId: 'pay-777' },
        nowMs,
        detail: 'the payment request was sent but the provider did not answer before the stop',
      }),
    );
    expect(ack).toEqual({ status: 'result_unknown' });

    const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(row!.status).toBe('result_unknown');

    const unknown = await eventsFor(taskId, TASK_EVENTS.resultUnknown);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]!.data).toMatchObject({ external_operation_id: 'pay-777' });
  });

  it('refuses an unknown outcome without a reason', async () => {
    const taskId = await insertTask('running');

    await cancelTask(taskId);

    await expect(
      withTransaction(pool, async (_tx, client) =>
        acknowledgeCancel(createTx(client), {
          tenantId,
          taskId,
          acknowledgedBy: 'executor-1',
          outcome: { status: 'result_unknown' },
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('refuses to acknowledge a task that has no pending cancel request', async () => {
    const taskId = await insertTask('running');

    await expect(
      withTransaction(pool, async (_tx, client) =>
        acknowledgeCancel(createTx(client), {
          tenantId,
          taskId,
          acknowledgedBy: 'executor-1',
          outcome: { status: 'cancelled' },
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('refuses to cancel work that already finished', async () => {
    for (const status of [
      'succeeded',
      'failed',
      'cancelled',
      'partially_succeeded',
      'result_unknown',
    ]) {
      const taskId = await insertTask(status);
      const outcome = await cancelTask(taskId);
      expect(outcome, status).toEqual({ status: 'refused', reason: 'terminal' });
    }
  });

  it('reports an unknown task instead of throwing', async () => {
    const outcome = await cancelTask(newId());
    expect(outcome).toEqual({ status: 'refused', reason: 'not_found' });
  });

  it('requires a reason', async () => {
    const taskId = await insertTask('queued');
    await expect(cancelTask(taskId, '   ')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('blocks dispatch of a task cancelled while it sat in the queue', async () => {
    const queued = await insertTask('queued');
    const cancelled = await insertTask('queued');
    const succeeded = await insertTask('succeeded');

    await cancelTask(cancelled);

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertDispatchable(createTx(client), tenantId, queued),
      ),
    ).resolves.toBeUndefined();

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertDispatchable(createTx(client), tenantId, cancelled),
      ),
    ).rejects.toThrow(/cancelled before dispatch/);

    await expect(
      withTransaction(pool, async (_tx, client) =>
        assertDispatchable(createTx(client), tenantId, succeeded),
      ),
    ).rejects.toThrow(/already finished/);
  });

  it('lists tasks waiting for an acknowledgement, and clears them once acknowledged', async () => {
    const taskId = await insertTask('running');
    await cancelTask(taskId);

    const pending = await withTransaction(pool, async (_tx, client) =>
      pendingCancellations(createTx(client), tenantId),
    );
    expect(pending.map((row) => row.taskId)).toEqual([taskId]);

    await withTransaction(pool, async (_tx, client) =>
      acknowledgeCancel(createTx(client), {
        tenantId,
        taskId,
        acknowledgedBy: 'executor-1',
        outcome: { status: 'cancelled' },
        nowMs: Date.now(),
      }),
    );

    expect(
      await withTransaction(pool, async (_tx, client) =>
        pendingCancellations(createTx(client), tenantId),
      ),
    ).toHaveLength(0);
  });

  it('cancels a batch and reports what happened to each task', async () => {
    const queued = await insertTask('queued');
    const running = await insertTask('running');
    const succeeded = await insertTask('succeeded');
    const nowMs = Date.now();

    const counts = await withTransaction(pool, async (_tx, client) => {
      const tx = createTx(client);
      return cancelTasksInStatuses(
        tx,
        {
          tenantId,
          taskIds: [queued, running, succeeded],
          requestedBy: 'operator-1',
          reason: 'draining the region',
          nowMs,
        },
        sessionPort(tx, nowMs),
      );
    });

    expect(counts).toEqual({ cancelled: 1, requested: 1, refused: 1 });
  });
});
