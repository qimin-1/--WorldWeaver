import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { eq } from 'drizzle-orm';

import { cleanTenant, createDb, tables } from '@world-harness/events';
import { newId } from '@world-harness/protocol';
import {
  DatabasePiOperationStore,
  resolveCurrentPiTaskAttempt,
  type PiOperation,
} from './pi-provider.js';

const url = process.env.WH_TEST_DATABASE_URL;
describe.skipIf(!url)('central Pi operation persistence', () => {
  const pool = new Pool({ connectionString: url, max: 2 });
  const db = createDb(pool);
  const tenantId = `pi-store-${newId()}`;
  const taskId = newId();
  const attemptId = newId();

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
    await db
      .insert(tables.tenants)
      .values({ id: tenantId, slug: tenantId, displayName: 'Pi store test' });
    await db.insert(tables.taskAttempts).values({
      id: attemptId,
      tenantId,
      taskId,
      attemptNo: 1,
      status: 'running',
      startedAt: new Date(),
    });
  });
  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  function operation(): PiOperation {
    return {
      operationId: `pi-${taskId}`,
      taskId,
      taskAttemptId: attemptId,
      requestHash: 'a'.repeat(64),
      request: {
        taskId,
        goal: 'sensitive synthetic task text',
        repository: 'acme/synthetic',
        branch: 'main',
        workspacePath: '/tmp/synthetic',
      },
      sessionId: 'wh-test-session',
      state: {
        operationId: `pi-${taskId}`,
        status: 'running',
        progress: 'running',
        changes: [],
        commandOutput: [],
        costMinor: null,
        startedAt: '2026-12-03T00:00:00.000Z',
        finishedAt: null,
      },
    };
  }

  it('links tool_operations to the running attempt and reloads without the task goal', async () => {
    const resolver = resolveCurrentPiTaskAttempt(db, tenantId);
    await expect(resolver(taskId)).resolves.toBe(attemptId);
    const store = new DatabasePiOperationStore(db, tenantId);
    await store.save(operation());
    const rows = await db
      .select()
      .from(tables.toolOperations)
      .where(eq(tables.toolOperations.tenantId, tenantId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: `pi-${taskId}`,
      taskAttemptId: attemptId,
      capabilityId: 'code.task.execute.v1',
      idempotencyKey: taskId,
      status: 'running',
    });
    expect(JSON.stringify(rows[0]!.lastKnownState)).not.toContain('sensitive synthetic task text');
    expect((await store.load())[0]).toMatchObject({ taskId, taskAttemptId: attemptId });
  });

  it('persists unknown outcomes and refuses an operation without an attempt', async () => {
    const store = new DatabasePiOperationStore(db, tenantId);
    await store.save({
      ...operation(),
      state: {
        ...operation().state,
        status: 'unknown',
        detail: 'provider disconnected',
        finishedAt: '2026-12-03T00:01:00.000Z',
      },
    });
    expect((await store.load())[0]?.state.status).toBe('unknown');
    const { taskAttemptId: _omitted, ...withoutAttempt } = operation();
    await expect(store.save(withoutAttempt)).rejects.toThrow(/require a task attempt/);
  });
});
