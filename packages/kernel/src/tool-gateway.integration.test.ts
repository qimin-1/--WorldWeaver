/**
 * Tool gateway ports against real PostgreSQL (WH-SPEC-001 §11.2, §11.3, §10.5, §37.4).
 *
 * What these tests pin down is the part unit tests cannot: that a refusal is written by a real
 * transaction, that an operation row really outlives the call, and that the lease claim is really
 * gone afterwards. The pipeline itself is tested with fakes in the capabilities package; here the
 * pipeline runs for real against the database-backed ports.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import {
  BUILTIN_CAPABILITIES,
  createArgumentValidator,
  invokeTool,
  seedBuiltinCapabilities,
  type CallContext,
  type GatewayPorts,
  type ToolExecutor,
} from '@world-harness/capabilities';
import { cleanTenant, createDb, tables, withTransaction, type Db } from '@world-harness/events';
import { newId, ProtocolError } from '@world-harness/protocol';
import { enterRegionForTask } from '@world-harness/regions';

import { concludeOperation, createGatewayPorts, operationsForAttempt } from './tool-gateway.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const METRICS = BUILTIN_CAPABILITIES.find(
  (capability) => capability.name === 'server.metrics.read.v1',
)!;
const LOGS = BUILTIN_CAPABILITIES.find((capability) => capability.name === 'server.logs.read.v1')!;
const CODE_TASK = BUILTIN_CAPABILITIES.find(
  (capability) => capability.name === 'code.task.execute.v1',
)!;

describe.skipIf(!hasTestDatabase)('tool gateway ports (§11.2, §11.3)', () => {
  let pool: Pool;
  let db: Db;
  let ports: GatewayPorts;
  let tenantId: string;
  let regionId: string;
  let taskId: string;
  let attemptId: string;
  let agentId: string;
  let sessionId: string;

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
    taskId = newId();
    attemptId = newId();
    agentId = newId();

    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `gateway-${tenantId.slice(0, 8)}`,
      displayName: 'gateway test',
      status: 'active',
    });
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Gateway region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    await seedBuiltinCapabilities(db, tenantId);
    await db.insert(tables.agentInstances).values({
      id: agentId,
      tenantId,
      agentDefinitionId: 'definition-1',
      definitionVersion: 1,
      status: 'executing',
      currentTaskId: taskId,
      currentRegionId: regionId,
    });
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'Read the metrics',
      goal: 'Report the load of the node',
      createdBy: 'user-1',
      spec: { task_spec_version: 1, completion_criteria: ['the load is reported'] },
      status: 'running',
      allowedRegions: [regionId],
      allowedCapabilities: [METRICS.name, LOGS.name],
      currentAttemptId: attemptId,
    });
    await db.insert(tables.taskAttempts).values({
      id: attemptId,
      tenantId,
      taskId,
      attemptNo: 1,
      agentInstanceId: agentId,
      status: 'running',
      superseded: false,
    });
    sessionId = (
      await withTransaction(pool, (tx) =>
        enterRegionForTask(tx, {
          tenantId,
          regionId,
          taskId,
          agentInstanceId: agentId,
          sessionTtlSeconds: 900,
        }),
      )
    ).id;

    ports = createGatewayPorts({
      db,
      pool,
      validateArgs: createArgumentValidator({ schemaFor: () => ({ type: 'object' }) }).validateArgs,
    });
  });

  function context(overrides: Partial<CallContext> = {}): CallContext {
    return {
      tenantId,
      principalId: `agent:${agentId}`,
      agentInstanceId: agentId,
      taskId,
      attemptId,
      presenceSessionId: sessionId,
      capabilityId: '',
      args: {},
      traceId: 'trace-1',
      idempotencyKey: 'call-1',
      ...overrides,
    };
  }

  async function capabilityIdOf(name: string): Promise<string> {
    const [row] = await db
      .select({ id: tables.capabilities.id })
      .from(tables.capabilities)
      .where(and(eq(tables.capabilities.tenantId, tenantId), eq(tables.capabilities.name, name)));
    if (row === undefined) throw new Error(`capability ${name} was not seeded`);
    return row.id;
  }

  function countingExecutor(output: unknown = { value: 42 }): {
    executor: ToolExecutor;
    invocations: () => number;
  } {
    let invocations = 0;
    return {
      invocations: () => invocations,
      executor: {
        async invokeCapability() {
          invocations += 1;
          return { kind: 'succeeded', output };
        },
      },
    };
  }

  async function operationRow(operationId: string) {
    const [row] = await db
      .select()
      .from(tables.toolOperations)
      .where(eq(tables.toolOperations.id, operationId));
    return row;
  }

  it('runs a capability end to end and leaves a settled, released operation', async () => {
    const run = countingExecutor();
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });

    const result = await invokeTool(ctx, run.executor, ports, { capability: METRICS });

    expect(result.providerStatus).toBe('succeeded');
    expect(result.output).toEqual({ value: 42 });
    expect(result.verificationRequired).toBe(true);
    expect(run.invocations()).toBe(1);

    const row = await operationRow(result.operationId);
    expect(row?.status).toBe('succeeded');
    expect((row?.lastKnownState as Record<string, unknown>)['output']).toEqual({ value: 42 });
    expect((row?.lastKnownState as Record<string, unknown>)['agent_instance_id']).toBe(agentId);

    // The lease is recorded and no longer held.
    const leases = await db
      .select()
      .from(tables.toolLeases)
      .where(eq(tables.toolLeases.tenantId, tenantId));
    expect(leases).toHaveLength(1);
    expect(leases[0]?.status).toBe('released');

    // The settlement is an event, so "what did this call return" is answerable later.
    const events = await db
      .select({ type: tables.events.eventType, subject: tables.events.aggregateId })
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId));
    expect(
      events.some(
        (event) => event.type === 'tool.finished' && event.subject === result.operationId,
      ),
    ).toBe(true);
  });

  it('reports the original operation on a repeated idempotency key instead of running twice', async () => {
    const run = countingExecutor();
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });

    const first = await invokeTool(ctx, run.executor, ports, { capability: METRICS });
    const second = await invokeTool(ctx, run.executor, ports, { capability: METRICS });

    expect(run.invocations()).toBe(1);
    expect(second.operationId).toBe(first.operationId);
    expect(second.providerStatus).toBe('succeeded');
  });

  it('refuses a capability outside the allowance of the task, and creates no operation', async () => {
    const run = countingExecutor();
    await db
      .update(tables.tasks)
      .set({ allowedCapabilities: [LOGS.name] })
      .where(eq(tables.tasks.id, taskId));
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });

    await expect(
      invokeTool(ctx, run.executor, ports, { capability: METRICS }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: expect.stringContaining('not in the allowance of the task'),
    });
    expect(run.invocations()).toBe(0);
    const operations = await db
      .select()
      .from(tables.toolOperations)
      .where(eq(tables.toolOperations.tenantId, tenantId));
    expect(operations).toHaveLength(0);
  });

  it('refuses a capability the presence session did not grant', async () => {
    const run = countingExecutor();
    const ctx = context({ capabilityId: await capabilityIdOf(LOGS.name) });

    // The session was entered for the task's whole allowance, so narrow it first.
    await db
      .update(tables.presenceSessions)
      .set({ allowedCapabilities: [METRICS.name] })
      .where(eq(tables.presenceSessions.id, sessionId));

    await expect(invokeTool(ctx, run.executor, ports, { capability: LOGS })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: expect.stringContaining('not part of this presence session'),
    });
  });

  it('refuses once the presence session has expired, even if nothing swept it yet', async () => {
    const run = countingExecutor();
    await db
      .update(tables.presenceSessions)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(tables.presenceSessions.id, sessionId));
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });

    await expect(
      invokeTool(ctx, run.executor, ports, { capability: METRICS }),
    ).rejects.toMatchObject({
      code: 'PRESENCE_SESSION_EXPIRED',
    });
    expect(run.invocations()).toBe(0);
  });

  it('refuses an attempt that is no longer the current one, and a finished task', async () => {
    const run = countingExecutor();
    const capabilityId = await capabilityIdOf(METRICS.name);

    await expect(
      invokeTool(context({ capabilityId, attemptId: 'older-attempt' }), run.executor, ports, {
        capability: METRICS,
      }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: expect.stringContaining('current attempt'),
    });

    await db.update(tables.tasks).set({ status: 'succeeded' }).where(eq(tables.tasks.id, taskId));
    await expect(
      invokeTool(context({ capabilityId }), run.executor, ports, { capability: METRICS }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: 'the task is succeeded' });
    expect(run.invocations()).toBe(0);
  });

  it('keeps a policy-gated capability shut: there is no decision path to open it', async () => {
    const run = countingExecutor();
    await db
      .update(tables.tasks)
      .set({ allowedCapabilities: [CODE_TASK.name] })
      .where(eq(tables.tasks.id, taskId));
    // The session has to grant it too, or the presence check refuses before the approval gate.
    await db
      .update(tables.presenceSessions)
      .set({ allowedCapabilities: [CODE_TASK.name] })
      .where(eq(tables.presenceSessions.id, sessionId));

    await expect(
      invokeTool(
        context({ capabilityId: await capabilityIdOf(CODE_TASK.name) }),
        run.executor,
        ports,
        { capability: CODE_TASK },
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(run.invocations()).toBe(0);
  });

  it('records a failure the capability reports instead of pretending it succeeded', async () => {
    const executor: ToolExecutor = {
      async invokeCapability() {
        return { kind: 'failed', errorCode: 'NODE_OFFLINE', message: 'the node is offline' };
      },
    };
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });

    const result = await invokeTool(ctx, executor, ports, { capability: METRICS });

    expect(result.providerStatus).toBe('failed');
    expect(result.errorCode).toBe('NODE_OFFLINE');
    const row = await operationRow(result.operationId);
    expect(row?.status).toBe('failed');
    expect((row?.lastKnownState as Record<string, unknown>)['error_code']).toBe('NODE_OFFLINE');
  });

  it('hands the verifier what the operations actually returned', async () => {
    const run = countingExecutor({ cpu_percent: 7 });
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });
    const result = await invokeTool(ctx, run.executor, ports, { capability: METRICS });

    const evidence = await operationsForAttempt(db, tenantId, attemptId);
    expect(evidence).toEqual([
      {
        operation_id: result.operationId,
        capability: METRICS.name,
        risk: 'R1',
        status: 'succeeded',
        output: { cpu_percent: 7 },
        error_code: null,
      },
    ]);
  });

  it('concludes a succeeded operation with the verdict and releases it', async () => {
    const run = countingExecutor();
    const ctx = context({ capabilityId: await capabilityIdOf(METRICS.name) });
    const { operationId } = await invokeTool(ctx, run.executor, ports, { capability: METRICS });

    const final = await withTransaction(pool, (tx) =>
      concludeOperation(tx, { tenantId, operationId, verdict: 'verified' }),
    );

    expect(final).toBe('released');
    const row = await operationRow(operationId);
    expect((row?.lastKnownState as Record<string, unknown>)['conclusion']).toBe('verified');

    // Releasing again is a no-op, not an illegal transition.
    const again = await withTransaction(pool, (tx) =>
      concludeOperation(tx, { tenantId, operationId, verdict: 'failed_verification' }),
    );
    expect(again).toBe('released');
    expect((await operationRow(operationId))?.lastKnownState).toMatchObject({
      conclusion: 'verified',
    });
  });

  it('releases an operation whose result was never established, without calling it a success', async () => {
    const operationId = newId();
    await db.insert(tables.toolOperations).values({
      id: operationId,
      tenantId,
      taskAttemptId: attemptId,
      capabilityId: await capabilityIdOf(METRICS.name),
      idempotencyKey: 'never-finished',
      normalizedInputHash: 'hash',
      providerOperationId: null,
      status: 'leased',
      resultArtifactId: null,
      lastKnownState: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const final = await withTransaction(pool, (tx) =>
      concludeOperation(tx, { tenantId, operationId, verdict: 'abandoned' }),
    );

    expect(final).toBe('released');
    const events = await db
      .select({ type: tables.events.eventType })
      .from(tables.events)
      .where(eq(tables.events.aggregateId, operationId));
    expect(events.map((event) => event.type)).not.toContain('tool.finished');
  });

  it('keeps a thrown refusal a ProtocolError, so the caller can name the reason', async () => {
    const run = countingExecutor();
    let caught: unknown;
    try {
      await invokeTool(
        context({ capabilityId: 'capability-that-does-not-exist' }),
        run.executor,
        ports,
        { capability: METRICS },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProtocolError);
    expect((caught as ProtocolError).code).toBe('VALIDATION_FAILED');
  });
});
