/**
 * Subtask roll-up integration tests (WH-SPEC-001 §12.2; acceptance TK-07).
 *
 * The interesting cases are not "all children succeeded" but the ones where a careless roll-up
 * lies: a child still running, a child whose result is unknown, and a mix that must be enumerated
 * rather than summarised.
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

import { computeSubtaskRollup, rollUpSubtasks, type ChildOutcome } from './rollup.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe('roll-up rules (pure)', () => {
  it('waits while any child is still running', () => {
    const rollup = computeSubtaskRollup([
      { taskId: 'a', status: 'succeeded' },
      { taskId: 'b', status: 'running' },
    ]);
    expect(rollup).toEqual({ status: 'waiting', pending: ['b'] });
  });

  it('succeeds only when every child succeeded', () => {
    expect(
      computeSubtaskRollup([
        { taskId: 'a', status: 'succeeded' },
        { taskId: 'b', status: 'succeeded' },
      ]).status,
    ).toBe('succeeded');
  });

  it('treats nothing achieved as failed', () => {
    expect(
      computeSubtaskRollup([
        { taskId: 'a', status: 'failed' },
        { taskId: 'b', status: 'cancelled' },
      ]).status,
    ).toBe('failed');
  });

  it('lets an unknown result outrank partial success', () => {
    const rollup = computeSubtaskRollup([
      { taskId: 'a', status: 'succeeded' },
      { taskId: 'b', status: 'result_unknown' },
      { taskId: 'c', status: 'failed' },
    ]);
    expect(rollup.status).toBe('result_unknown');
  });

  it('refuses an empty child set', () => {
    expect(() => computeSubtaskRollup([])).toThrow(/no children/);
  });
});

describe.skipIf(!hasTestDatabase)('subtask roll-up (§12.2, TK-07)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let parentId: string;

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
    parentId = await insertTask('running', null);
  });

  async function insertTask(
    status: string,
    parent: string | null,
    errorCode?: string,
  ): Promise<string> {
    const id = newId();
    await db.insert(tables.tasks).values({
      id,
      tenantId,
      title: parent === null ? 'Parent task' : `Subtask ${id.slice(0, 6)}`,
      goal: 'Deliver one part',
      createdBy: 'operator-1',
      spec: {
        task_spec_version: 1,
        task_id: id,
        tenant_id: tenantId,
        title: 'Task',
        goal: 'Deliver one part',
        created_by: 'operator-1',
        allowed_regions: [],
        allowed_capabilities: [],
        completion_criteria: ['the part exists'],
      },
      status,
      ...(parent === null ? {} : { parentTaskId: parent }),
    });

    if (errorCode !== undefined) {
      await db.insert(tables.taskAttempts).values({
        id: newId(),
        tenantId,
        taskId: id,
        attemptNo: 1,
        status: 'failed',
        errorCode,
        startedAt: new Date(),
        finishedAt: new Date(),
      });
    }
    return id;
  }

  async function roll() {
    return withTransaction(pool, async (_tx, client) =>
      rollUpSubtasks(createTx(client), {
        tenantId,
        parentTaskId: parentId,
        nowMs: Date.now(),
      }),
    );
  }

  async function parentStatus(): Promise<string> {
    const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, parentId));
    return row!.status;
  }

  it('marks the parent succeeded when every child succeeded', async () => {
    await insertTask('succeeded', parentId);
    await insertTask('succeeded', parentId);

    const result = await roll();
    expect(result).toMatchObject({ applied: true, parentStatus: 'succeeded' });
    expect(await parentStatus()).toBe('succeeded');

    const events = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(and(eq(tables.events.tenantId, tenantId), eq(tables.events.taskId, parentId)));
    expect(events.map((event) => event.data)).toContainEqual(
      expect.objectContaining({ child_count: 2 }),
    );
  });

  it('enumerates a partial success, including each failure code', async () => {
    const ok = await insertTask('succeeded', parentId);
    const bad = await insertTask('failed', parentId, 'PROVIDER_UNHEALTHY');
    const skipped = await insertTask('cancelled', parentId);

    const result = await roll();
    expect(result.rollup).toMatchObject({
      status: 'partially_succeeded',
      succeeded: [ok],
      cancelled: [skipped],
    });
    expect((result.rollup as { readonly failed: readonly ChildOutcome[] }).failed).toEqual([
      { taskId: bad, status: 'failed', errorCode: 'PROVIDER_UNHEALTHY' },
    ]);
    expect(await parentStatus()).toBe('partially_succeeded');

    const [event] = await db
      .select({ type: tables.events.eventType, data: tables.events.data })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.taskId, parentId),
          eq(tables.events.eventType, 'task.partially_succeeded'),
        ),
      );
    expect(event!.data).toMatchObject({
      succeeded_ids: [ok],
      cancelled_ids: [skipped],
      failed: [{ task_id: bad, error_code: 'PROVIDER_UNHEALTHY' }],
    });
  });

  it('marks the parent failed when no child produced anything', async () => {
    await insertTask('failed', parentId, 'VALIDATION_FAILED');
    await insertTask('cancelled', parentId);

    const result = await roll();
    expect(result).toMatchObject({ applied: true, parentStatus: 'failed' });
    expect(await parentStatus()).toBe('failed');
  });

  it('does not move the parent while a child is still running', async () => {
    await insertTask('succeeded', parentId);
    const pending = await insertTask('running', parentId);

    const result = await roll();
    expect(result).toEqual({
      rollup: { status: 'waiting', pending: [pending] },
      applied: false,
      parentStatus: 'running',
    });
    expect(await parentStatus()).toBe('running');
  });

  it('forces reconciliation when a child result is unknown', async () => {
    await insertTask('succeeded', parentId);
    const unknown = await insertTask('result_unknown', parentId);

    const result = await roll();
    expect(result.rollup.status).toBe('result_unknown');
    expect(await parentStatus()).toBe('result_unknown');

    const [event] = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.taskId, parentId),
          eq(tables.events.eventType, 'task.result_unknown'),
        ),
      );
    expect(event!.data).toMatchObject({ unknown_ids: [unknown] });
  });

  it('counts a partially-succeeded child as partial, not as success', async () => {
    await insertTask('partially_succeeded', parentId);
    await insertTask('failed', parentId, 'CONTRACT_MISMATCH');

    const result = await roll();
    expect(result.rollup.status).toBe('partially_succeeded');
    expect((result.rollup as { readonly succeeded: readonly string[] }).succeeded).toHaveLength(0);
    expect((result.rollup as { readonly partial: readonly string[] }).partial).toHaveLength(1);
  });

  it('refuses a parent with no children', async () => {
    await expect(roll()).rejects.toThrow(/no children/);
  });

  it('refuses a missing or already-terminal parent', async () => {
    await expect(
      withTransaction(pool, async (_tx, client) =>
        rollUpSubtasks(createTx(client), {
          tenantId,
          parentTaskId: newId(),
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await insertTask('succeeded', parentId);
    await db.update(tables.tasks).set({ status: 'succeeded' }).where(eq(tables.tasks.id, parentId));
    await expect(roll()).rejects.toThrow(/terminal/);
  });
});
