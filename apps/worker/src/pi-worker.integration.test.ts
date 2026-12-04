import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { eq } from 'drizzle-orm';

import { cleanTenant, createDb, tables } from '@world-harness/events';
import { newId } from '@world-harness/protocol';
import { FakeCodeProvider } from '@world-harness/region-coding';
import { PiTaskWorker } from './pi-worker.js';

const url = process.env.WH_TEST_DATABASE_URL;
describe.skipIf(!url)('Pi task worker (§35.7)', () => {
  const pool = new Pool({ connectionString: url, max: 2 });
  const db = createDb(pool);
  const tenantId = `pi-worker-${newId()}`;
  const taskId = newId();
  const attemptId = newId();

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
    await db
      .insert(tables.tenants)
      .values({ id: tenantId, slug: tenantId, displayName: 'Pi worker test' });
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'Synthetic Pi task',
      goal: 'Write a synthetic answer',
      createdBy: 'agent:test',
      spec: {
        data_scope: {
          code_task: { workspace_name: 'repo-one', repository: 'synthetic/repo', branch: 'main' },
        },
        allowed_capabilities: ['code.task.execute.v1'],
      },
      status: 'dispatching',
      allowedRegions: [],
      allowedCapabilities: ['code.task.execute.v1'],
      currentAttemptId: attemptId,
    });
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

  function provider(): FakeCodeProvider {
    return new FakeCodeProvider('/tmp');
  }

  it('starts only declared code tasks and completes the central attempt', async () => {
    const pi = provider().setScript({ kind: 'finish', status: 'succeeded' });
    const worker = new PiTaskWorker({ db, tenantId, provider: pi, allowedRoot: '/tmp' });
    const started = await worker.tick();
    expect(started.started).toBe(1);
    const completed = await worker.tick();
    expect(completed.completed).toBe(1);
    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(task?.status).toBe('succeeded');
    const [attempt] = await db
      .select()
      .from(tables.taskAttempts)
      .where(eq(tables.taskAttempts.id, attemptId));
    expect((attempt?.result as { operation_id?: string } | undefined)?.operation_id).toBe(
      `op-${taskId}`,
    );
  });

  it('acknowledges a real provider cancellation rather than restarting the task', async () => {
    const pi = provider().setScript({ kind: 'progress', text: 'working' });
    const worker = new PiTaskWorker({ db, tenantId, provider: pi, allowedRoot: '/tmp' });
    await worker.tick();
    await db
      .update(tables.tasks)
      .set({ status: 'cancel_requested' })
      .where(eq(tables.tasks.id, taskId));
    await worker.tick();
    const result = await worker.tick();
    expect(result.cancelled).toBe(1);
    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(task?.status).toBe('cancelled');
    expect((await worker.tick()).started).toBe(0);
  });

  it('keeps unknown outcomes in reconciliation instead of completing successfully', async () => {
    const pi = provider().setScript({ kind: 'finish', status: 'unknown', detail: 'disconnected' });
    const worker = new PiTaskWorker({ db, tenantId, provider: pi, allowedRoot: '/tmp' });
    await worker.tick();
    await db
      .update(tables.tasks)
      .set({ status: 'cancel_requested' })
      .where(eq(tables.tasks.id, taskId));
    const result = await worker.tick();
    expect(result.unknown).toBe(1);
    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(task?.status).toBe('result_unknown');
  });

  it('fails path escapes before the provider is called', async () => {
    await db
      .update(tables.tasks)
      .set({
        spec: { data_scope: { code_task: { workspace_name: '../escape' } } },
      })
      .where(eq(tables.tasks.id, taskId));
    const pi = provider();
    const worker = new PiTaskWorker({ db, tenantId, provider: pi, allowedRoot: '/tmp' });
    const result = await worker.tick();
    expect(result.failed).toBe(1);
    expect(result.started).toBe(0);
    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(task?.status).toBe('failed');
  });
});
