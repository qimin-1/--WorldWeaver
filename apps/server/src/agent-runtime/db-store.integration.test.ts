/**
 * The agent runtime's store against real PostgreSQL (WH-SPEC-001 §8.3, §8.5, §12.3, §13).
 *
 * What only a real database can show: that a claim is a compare-and-set two callers cannot both
 * win, that a task is never left `running` unattended, that a status change is written together
 * with its event, and that reconciliation repairs the states a dead process — or a seed fixture —
 * leaves behind.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { FakeProvider, ModelGateway } from '@world-harness/models';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { newId } from '@world-harness/protocol';

import { ensureBootstrap } from '../main.js';
import type { ModelUsageRecord } from '../model-runtime.js';
import { createDbTurnStore, VERIFIER_PRINCIPAL, type AgentModelRuntime } from './db-store.js';
import type { ClaimedTask, TurnScope, TurnStore } from './types.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;
const PASSWORD = ['test', 'only', 'runtime', 'owner', 'passphrase'].join('-');
const DAY_MS = 86_400_000;

/** A model runtime that resolves a scripted gateway and keeps its usage rows in memory. */
function fakeModelRuntime(): AgentModelRuntime & { usage: ModelUsageRecord[] } {
  const usage: ModelUsageRecord[] = [];
  const gateway = new ModelGateway({
    routes: [
      {
        provider: new FakeProvider({ slug: 'runtime-fake' }),
        providerSlug: 'runtime-fake',
        model: 'fake-small',
        maxSensitivity: 'internal',
        external: true,
        costRank: 1,
        enabled: true,
      },
    ],
  });
  return {
    usage,
    completeChat: async () => {
      throw new Error('the agent runtime does not use the single-shot path');
    },
    resolveModel: async () => ({
      gateway,
      model: 'fake-small',
      providerSlug: 'runtime-fake',
      providerId: 'provider-row',
      maxSensitivity: 'internal',
      maxContextTokens: null,
      maxOutputTokens: null,
    }),
    recordModelUsage: async (record) => {
      usage.push(record);
    },
  };
}

describe.skipIf(!hasTestDatabase)('agent runtime store (§8.3, §12.3)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  /** The previous test's tenant, removed first thing in the next one. */
  let previousTenantId: string | undefined;
  let definitionId: string;
  let regionId: string;
  let store: TurnStore;
  let modelRuntime: AgentModelRuntime & { usage: ModelUsageRecord[] };
  /** Fresh agents per test: `free` is idle with nothing to do, `busy` is mid-task. */
  let free: string;
  let busy: string;
  let liveTask: string;
  let liveAttempt: string;

  const agent = async (id: string) =>
    (await db.select().from(tables.agentInstances).where(eq(tables.agentInstances.id, id)))[0]!;
  const task = async (id: string) =>
    (await db.select().from(tables.tasks).where(eq(tables.tasks.id, id)))[0]!;
  const message = async (id: string) =>
    (await db.select().from(tables.taskInbox).where(eq(tables.taskInbox.id, id)))[0]!;

  async function makeAgent(status: string, currentTaskId: string | null = null): Promise<string> {
    const id = newId();
    await db.insert(tables.agentInstances).values({
      id,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status,
      currentTaskId,
    });
    return id;
  }

  async function makeTask(input: {
    status: string;
    codeTask?: boolean;
    ageMs?: number;
    capabilities?: string[];
    regions?: string[];
    createdBy?: string;
  }): Promise<string> {
    const id = newId();
    const at = new Date(Date.now() - (input.ageMs ?? 0));
    await db.insert(tables.tasks).values({
      id,
      tenantId,
      title: `task ${id.slice(0, 6)}`,
      goal: 'read the node metrics and report',
      createdBy: input.createdBy ?? 'user-1',
      spec: {
        task_spec_version: 1,
        completion_criteria: ['the load is reported'],
        // The marker the coding worker keys on; the centre must leave such a task alone.
        ...(input.codeTask ? { data_scope: { code_task: { workspace_name: 'repo' } } } : {}),
      },
      status: input.status,
      allowedRegions: input.regions ?? [],
      allowedCapabilities: input.capabilities ?? [],
      createdAt: at,
      updatedAt: at,
    });
    return id;
  }

  async function makeAttempt(taskId: string, agentId: string): Promise<string> {
    const attemptId = newId();
    await db.insert(tables.taskAttempts).values({
      id: attemptId,
      tenantId,
      taskId,
      attemptNo: 1,
      agentInstanceId: agentId,
      status: 'running',
      superseded: false,
    });
    await db
      .update(tables.tasks)
      .set({ currentAttemptId: attemptId })
      .where(eq(tables.tasks.id, taskId));
    return attemptId;
  }

  async function inboxFor(agentId: string, text: string, ageMs = 0): Promise<string> {
    const id = newId();
    await db.insert(tables.taskInbox).values({
      id,
      tenantId,
      agentInstanceId: agentId,
      taskId: null,
      sessionId: null,
      kind: 'suggestion',
      body: { text, from: 'user-1' },
      claimedAt: null,
      createdAt: new Date(Date.now() - ageMs),
    });
    return id;
  }

  async function stopTheWorld(): Promise<void> {
    await db.insert(tables.globalControls).values({
      tenantId,
      stopped: true,
      stoppedAt: new Date(),
      stoppedBy: 'user-1',
      reason: 'maintenance',
      updatedAt: new Date(),
    });
  }

  const scopeOf = (agentId: string, taskId: string | null = null): TurnScope => ({
    tenantId: tenantId,
    agentInstanceId: agentId,
    taskId,
  });

  const actionsFor = (agentId: string, taskId: string | null) =>
    store.toolkitActions({ ...scopeOf(agentId, taskId), attemptId: null });

  /** A centre task dispatched to `free`, the way the scheduler leaves it. */
  async function dispatchTo(
    agentId: string,
    capabilities = ['server.metrics.read.v1'],
  ): Promise<string> {
    const id = await makeTask({ status: 'dispatching', capabilities, regions: [regionId] });
    await makeAttempt(id, agentId);
    await db
      .update(tables.agentInstances)
      .set({ status: 'queued', currentTaskId: id })
      .where(eq(tables.agentInstances.id, agentId));
    return id;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    modelRuntime = fakeModelRuntime();
    store = createDbTurnStore({
      db,
      pool,
      modelRuntime,
      regionDefaults: { max_workers: 2, max_observers: 10, session_ttl_seconds: 900 },
      maxSessionTtlSeconds: 3_600,
      historyMessages: 6,
      defaultTaskBudgetMinor: 50,
    });
  });

  afterAll(async () => {
    if (previousTenantId !== undefined) await cleanTenant(db, previousTenantId);
    await pool.end();
  });

  beforeEach(async () => {
    if (previousTenantId !== undefined) await cleanTenant(db, previousTenantId);
    // Cleanup removes the tenant and its user too, so every test starts from a fresh bootstrap.
    const boot = await ensureBootstrap(db, {
      tenantSlug: `runtime-store-${newId().slice(-8)}`,
      username: 'owner',
      password: PASSWORD,
    });
    tenantId = boot.tenantId;
    previousTenantId = tenantId;
    definitionId = newId();
    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: 'runtime-agent',
      displayName: 'Runtime agent',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentDefinitionVersions).values({
      tenantId,
      agentDefinitionId: definitionId,
      versionNo: 1,
      role: 'worker',
      definition: { model_policy: { profile_ref: 'default' } },
      publishedAt: new Date(),
      publishedBy: boot.userId,
    });
    await db.insert(tables.modelProviders).values({
      id: 'provider-row',
      tenantId,
      slug: 'runtime-fake',
      kind: 'openai-compatible',
      displayName: 'Runtime fake',
      credentialRef: 'secret:test',
      baseUrl: 'https://models.example.invalid/v1',
      capabilities: { models: ['fake-small'] },
      enabled: true,
    });
    regionId = newId();
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Runtime region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });

    free = await makeAgent('idle');
    busy = await makeAgent('executing');
    liveTask = await makeTask({ status: 'running' });
    liveAttempt = await makeAttempt(liveTask, busy);
    await db
      .update(tables.agentInstances)
      .set({ currentTaskId: liveTask })
      .where(eq(tables.agentInstances.id, busy));
  });

  // -------------------------------------------------------------------------

  it('reconciles what a dead process or a seed fixture left: nothing stays running unattended', async () => {
    // A task marked running that no attempt was ever assigned to, and an idle agent pointing at it.
    const orphan = await makeTask({ status: 'running', ageMs: 3 * DAY_MS });
    const pointing = await makeAgent('idle', orphan);
    // An agent left mid-turn with no task at all.
    const midTurn = await makeAgent('reasoning');
    // The coding worker's domain: left alone even when it looks abandoned.
    const coding = await makeTask({ status: 'running', codeTask: true, ageMs: 3 * DAY_MS });

    const report = await store.reconcile(tenantId, { staleBeforeMs: 60_000 });

    expect(report).toEqual({ parked_tasks: 1, released_agents: 2 });
    expect((await task(orphan)).status).toBe('blocked');
    expect(await agent(pointing)).toMatchObject({ status: 'idle', currentTaskId: null });
    expect(await agent(midTurn)).toMatchObject({ status: 'idle', currentTaskId: null });
    // Work that is genuinely in flight, and the coding task, are untouched.
    expect((await task(liveTask)).status).toBe('running');
    expect(await agent(busy)).toMatchObject({ status: 'executing', currentTaskId: liveTask });
    expect((await task(coding)).status).toBe('running');

    const events = await db
      .select({ type: tables.events.eventType })
      .from(tables.events)
      .where(and(eq(tables.events.tenantId, tenantId), eq(tables.events.aggregateId, orphan)));
    expect(events.some((event) => event.type === 'task.blocked')).toBe(true);
  });

  it('parks a task that stopped showing progress, releasing its agent', async () => {
    const worker = await makeAgent('executing', liveTask);
    await db
      .update(tables.tasks)
      .set({ updatedAt: new Date(Date.now() - 3 * DAY_MS) })
      .where(eq(tables.tasks.id, liveTask));
    await db
      .update(tables.agentInstances)
      .set({ currentTaskId: null })
      .where(eq(tables.agentInstances.id, busy));

    const report = await store.reconcile(tenantId, { staleBeforeMs: 60_000 });

    expect(report.parked_tasks).toBe(1);
    expect((await task(liveTask)).status).toBe('blocked');
    expect(await agent(worker)).toMatchObject({ status: 'idle', currentTaskId: null });
  });

  it('puts a task found mid-verification back to blocked, since nobody can finish verifying it', async () => {
    await db
      .update(tables.tasks)
      .set({ status: 'verifying', updatedAt: new Date(Date.now() - 3 * DAY_MS) })
      .where(eq(tables.tasks.id, liveTask));
    await db
      .update(tables.agentInstances)
      .set({ status: 'verifying' })
      .where(eq(tables.agentInstances.id, busy));

    await store.reconcile(tenantId, { staleBeforeMs: 60_000 });

    expect((await task(liveTask)).status).toBe('blocked');
    expect(await agent(busy)).toMatchObject({ status: 'idle', currentTaskId: null });
  });

  it('leaves a recently active task and its agent alone', async () => {
    const report = await store.reconcile(tenantId, { staleBeforeMs: 60_000 });

    expect(report).toEqual({ parked_tasks: 0, released_agents: 0 });
    expect((await task(liveTask)).status).toBe('running');
    expect(await agent(busy)).toMatchObject({ status: 'executing', currentTaskId: liveTask });
  });

  it('claims the oldest unanswered message of a free agent, once', async () => {
    const older = await inboxFor(free, '第一条', 60_000);
    const newer = await inboxFor(free, '第二条', 30_000);
    // Addressed to a task, or to an agent that is busy: not a conversation message to take.
    await inboxFor(busy, '忙的时候发的');
    await db.insert(tables.taskInbox).values({
      id: newId(),
      tenantId,
      agentInstanceId: free,
      taskId: liveTask,
      sessionId: null,
      kind: 'suggestion',
      body: { text: '给任务的', from: 'user-1' },
      claimedAt: null,
    });

    const claimed = await store.claimConversation(tenantId);

    expect(claimed).toMatchObject({
      tenantId,
      agentInstanceId: free,
      id: older,
      kind: 'suggestion',
      body: '第一条',
    });
    expect((await message(older)).claimedAt).not.toBeNull();
    expect((await agent(free)).status).toBe('queued');
    // The agent is no longer free, so nothing else is taken.
    expect(await store.claimConversation(tenantId)).toBeNull();
    expect((await message(newer)).claimedAt).toBeNull();
  });

  it('claims nothing while the world is stopped', async () => {
    await inboxFor(free, '停止之后发的');
    await stopTheWorld();

    expect(await store.claimConversation(tenantId)).toBeNull();
    expect((await agent(free)).status).toBe('idle');
  });

  it('takes a dispatched task and starts it; skips the coding worker’s tasks and paused agents', async () => {
    const coder = await makeAgent('queued');
    const codingTask = await makeTask({ status: 'dispatching', codeTask: true });
    await makeAttempt(codingTask, coder);
    await db
      .update(tables.agentInstances)
      .set({ currentTaskId: codingTask })
      .where(eq(tables.agentInstances.id, coder));
    const paused = await makeAgent('paused');
    const pausedTask = await makeTask({ status: 'dispatching' });
    await makeAttempt(pausedTask, paused);
    await db
      .update(tables.agentInstances)
      .set({ currentTaskId: pausedTask })
      .where(eq(tables.agentInstances.id, paused));
    const centreTask = await dispatchTo(free);

    const claimed = await store.claimTask(tenantId);

    expect(claimed).toMatchObject({ agentInstanceId: free, taskId: centreTask });
    expect((await task(centreTask)).status).toBe('running');
    expect((await agent(free)).status).toBe('executing');
    expect((await task(codingTask)).status).toBe('dispatching');
    expect((await task(pausedTask)).status).toBe('dispatching');
    expect(await agent(paused)).toMatchObject({ status: 'paused', currentTaskId: pausedTask });
    // Nothing else is takeable.
    expect(await store.claimTask(tenantId)).toBeNull();
  });

  it('keeps an agent’s status changes legal and on record', async () => {
    expect(await store.setAgentStatus(scopeOf(free), 'reasoning', 'test')).toBe(true);
    expect((await agent(free)).status).toBe('reasoning');

    expect(await store.setAgentStatus(scopeOf(free), 'executing', 'test')).toBe(true);
    expect((await agent(free)).status).toBe('executing');

    const changes = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'agent.status_changed'),
          eq(tables.events.aggregateId, free),
        ),
      );
    // idle→queued, queued→reasoning, reasoning→waiting_tool, waiting_tool→executing.
    expect(changes).toHaveLength(4);
    expect(await store.setAgentStatus(scopeOf(free), 'terminated', 'test')).toBe(true);
    // No legal route from a terminal status: reported, not forced.
    expect(await store.setAgentStatus(scopeOf(free), 'reasoning', 'test')).toBe(false);
    expect((await agent(free)).status).toBe('terminated');
  });

  it('keeps a paused agent paused, and settles a finished conversation agent to idle', async () => {
    await store.setAgentStatus(scopeOf(free), 'reasoning', 'test');
    await store.settleAgent(scopeOf(free));
    expect(await agent(free)).toMatchObject({ status: 'idle', currentTaskId: null });

    const paused = await makeAgent('paused', liveTask);
    await store.settleAgent(scopeOf(paused));
    // Pausing is the user's act; the stale task pointer is not.
    expect(await agent(paused)).toMatchObject({ status: 'paused', currentTaskId: null });
  });

  it('posts an assistant message and gives a claimed message back', async () => {
    const id = await inboxFor(free, '待答');

    await store.postAssistant({
      scope: scopeOf(free, liveTask),
      text: 'CPU 是 12%。',
      providerSlug: 'runtime-fake',
      model: 'fake-small',
      tracePrefix: 'task:1:1',
    });
    await db
      .update(tables.taskInbox)
      .set({ claimedAt: new Date() })
      .where(eq(tables.taskInbox.id, id));
    await store.unclaimMessage(id);

    const posted = await db
      .select()
      .from(tables.taskInbox)
      .where(and(eq(tables.taskInbox.tenantId, tenantId), eq(tables.taskInbox.kind, 'assistant')));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      agentInstanceId: free,
      taskId: liveTask,
      body: {
        text: 'CPU 是 12%。',
        from: free,
        role: 'assistant',
        provider_slug: 'runtime-fake',
        model: 'fake-small',
        model_request_trace: 'task:1:1',
      },
    });
    expect((await message(id)).claimedAt).toBeNull();
  });

  it('records model usage against the provider row, and refuses an unknown provider', async () => {
    await store.recordModelCall({
      scope: scopeOf(free, liveTask),
      attemptId: liveAttempt,
      traceId: 'task:1:1',
      providerSlug: 'runtime-fake',
      model: 'fake-small',
      usage: { inputTokens: 120, outputTokens: 30 },
      costMinor: null,
      errorCode: null,
    });

    expect(modelRuntime.usage.at(-1)).toMatchObject({
      tenantId,
      providerId: 'provider-row',
      taskId: liveTask,
      attemptId: liveAttempt,
      inputTokens: 120,
      status: 'succeeded',
    });
    await expect(
      store.recordModelCall({
        scope: scopeOf(free),
        attemptId: null,
        traceId: 'conv:1:1',
        providerSlug: 'not-connected',
        model: 'fake-small',
        usage: { inputTokens: 0, outputTokens: 0 },
        costMinor: null,
        errorCode: null,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNHEALTHY' });
  });

  it('reports why a turn must stop: the world, the agent, or the task', async () => {
    expect(await store.shouldStop(scopeOf(free))).toBeNull();

    await db
      .update(tables.agentInstances)
      .set({ status: 'paused' })
      .where(eq(tables.agentInstances.id, free));
    expect(await store.shouldStop(scopeOf(free))).toBe('agent_paused');

    await db
      .update(tables.tasks)
      .set({ status: 'cancel_requested' })
      .where(eq(tables.tasks.id, liveTask));
    expect(await store.shouldStop(scopeOf(busy, liveTask))).toBe('cancel_requested');

    await stopTheWorld();
    expect(await store.shouldStop(scopeOf(busy, liveTask))).toBe('global_stop');
  });

  it('enters a region for a task, moves the agent there, and takes the region away on leaving', async () => {
    const centreTask = await makeTask({
      status: 'running',
      capabilities: ['server.metrics.read.v1'],
      regions: [regionId],
    });

    const entered = await actionsFor(free, centreTask).enterRegion({ regionId });

    expect(entered.session).toMatchObject({
      regionId,
      taskId: centreTask,
      agentInstanceId: free,
      allowedCapabilities: ['server.metrics.read.v1'],
    });
    expect(entered.region).toMatchObject({
      id: regionId,
      display_name: 'Runtime region',
      state: 'active',
    });
    expect((await agent(free)).currentRegionId).toBe(regionId);

    await actionsFor(free, centreTask).leaveRegion(entered.session.id);

    const sessions = await db
      .select({ status: tables.presenceSessions.status })
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, entered.session.id));
    expect(sessions[0]?.status).toBe('closed');
    expect((await agent(free)).currentRegionId).toBeNull();
  });

  it('asks only for what the region provides within the task’s allowance', async () => {
    await db.insert(tables.regionVersions).values({
      regionId,
      tenantId,
      versionNo: 1,
      bundle: { capabilities: ['server.logs.read.v1', 'server.metrics.read.v1'] },
      capabilityVersions: {},
      createdAt: new Date(),
    });
    const centreTask = await makeTask({
      status: 'running',
      capabilities: ['server.metrics.read.v1', 'device.state.read.v1'],
      regions: [regionId],
    });

    const entered = await actionsFor(free, centreTask).enterRegion({ regionId });

    // `device.state.read.v1` is allowed by the task but not provided here; the rest is granted.
    expect(entered.session.allowedCapabilities).toEqual(['server.metrics.read.v1']);
  });

  it('refuses to enter a region that provides none of the task’s capabilities', async () => {
    await db.insert(tables.regionVersions).values({
      regionId,
      tenantId,
      versionNo: 1,
      bundle: { capabilities: ['server.logs.read.v1'] },
      capabilityVersions: {},
      createdAt: new Date(),
    });
    const centreTask = await makeTask({
      status: 'running',
      capabilities: ['server.metrics.read.v1'],
      regions: [regionId],
    });

    await expect(actionsFor(free, centreTask).enterRegion({ regionId })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: expect.stringContaining('provides none of the capabilities'),
    });
    expect((await agent(free)).currentRegionId).toBeNull();
  });

  it('creates a queued task from a conversation and lists it', async () => {
    const created = await actionsFor(free, null).createTask({
      title: '查看负载',
      goal: '读取负载并报告',
      regionId,
      capabilities: ['server.metrics.read.v1'],
      completionCriteria: ['负载已报告'],
    });

    expect(created.status).toBe('queued');
    expect(await task(created.taskId)).toMatchObject({
      status: 'queued',
      allowedRegions: [regionId],
      allowedCapabilities: ['server.metrics.read.v1'],
      createdBy: `agent:${free}`,
      // An agent-authored task is never unbounded: a loop that creates tasks would otherwise
      // spend without limit, and the gateway has nothing to refuse against (§9.6).
      budget: { max_model_cost: 50 },
    });
    expect(await actionsFor(free, null).listTasks(5)).toEqual([
      expect.objectContaining({ task_id: created.taskId, title: '查看负载', status: 'queued' }),
      expect.objectContaining({ task_id: liveTask }),
    ]);
  });

  it('reads the remaining budget of a running task from the persisted counters', async () => {
    const centreTask = await dispatchTo(free);
    await db
      .update(tables.tasks)
      .set({ budget: { max_model_cost: 100 }, spentModelMinor: 37 })
      .where(eq(tables.tasks.id, centreTask));

    // Two workers must see the same number, so it comes from the row and not from memory.
    expect(await store.remainingBudget(scopeOf(free, centreTask))).toBe(63);

    await db
      .update(tables.tasks)
      .set({ spentModelMinor: 100 })
      .where(eq(tables.tasks.id, centreTask));
    expect(await store.remainingBudget(scopeOf(free, centreTask))).toBe(0);
  });

  it('treats a conversation turn and an unbounded task as unlimited', async () => {
    expect(await store.remainingBudget(scopeOf(free, null))).toBeNull();

    const unbounded = await makeTask({ status: 'dispatching', regions: [regionId] });
    expect(await store.remainingBudget(scopeOf(free, unbounded))).toBeNull();
  });

  it('runs a claimed task to the end: verification, success, agent released', async () => {
    const centreTask = await dispatchTo(free);
    const claimed = (await store.claimTask(tenantId)) as ClaimedTask;
    await store.setAgentStatus(scopeOf(free, centreTask), 'reasoning', 'test');

    await store.beginVerification(claimed);
    expect((await task(centreTask)).status).toBe('verifying');
    expect((await agent(free)).status).toBe('verifying');

    const verification = await store.recordVerification({
      task: claimed,
      executorPrincipal: `agent:${free}`,
      requiredGrade: 'E1',
      evidence: [
        {
          grade: 'E1',
          source: 'tool-gateway:operation',
          ref: 'tool_operation:1',
          observedAt: new Date().toISOString(),
        },
      ],
      checks: [{ name: 'answer_present', expected: 'present', actual: 'present', passed: true }],
    });
    expect(verification.conclusion).toBe('passed');

    await store.finishTask({
      task: claimed,
      status: 'succeeded',
      verdict: 'verified',
      result: { summary: 'done' },
    });

    expect((await task(centreTask)).status).toBe('succeeded');
    expect(await agent(free)).toMatchObject({
      status: 'idle',
      currentTaskId: null,
      currentRegionId: null,
    });
    const rows = await db
      .select({
        verifier: tables.verifications.verifierPrincipalId,
        conclusion: tables.verifications.conclusion,
      })
      .from(tables.verifications)
      .where(eq(tables.verifications.taskId, centreTask));
    expect(rows).toEqual([{ verifier: VERIFIER_PRINCIPAL, conclusion: 'passed' }]);
  });

  it('refuses a verification offered by the agent that did the work', async () => {
    const claimed: ClaimedTask = {
      tenantId: tenantId,
      agentInstanceId: free,
      taskId: liveTask,
      attemptId: liveAttempt,
    };
    await expect(
      store.recordVerification({
        task: claimed,
        executorPrincipal: VERIFIER_PRINCIPAL,
        requiredGrade: 'E1',
        evidence: [],
        checks: [{ name: 'x', expected: 'a', actual: 'a', passed: true }],
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('parks a running task as blocked, or acknowledges a cancel, and never leaves the agent assigned', async () => {
    const parked = await makeTask({ status: 'running', capabilities: ['server.metrics.read.v1'] });
    const parkedAttempt = await makeAttempt(parked, free);
    await db
      .update(tables.agentInstances)
      .set({ status: 'reasoning', currentTaskId: parked })
      .where(eq(tables.agentInstances.id, free));
    await store.parkTask({
      task: {
        tenantId: tenantId,
        agentInstanceId: free,
        taskId: parked,
        attemptId: parkedAttempt,
      },
      detail: 'stopped: global_stop',
      cancel: false,
    });
    expect((await task(parked)).status).toBe('blocked');
    expect(await agent(free)).toMatchObject({ status: 'idle', currentTaskId: null });

    const cancelled = await makeTask({ status: 'cancel_requested' });
    const cancelledAttempt = await makeAttempt(cancelled, free);
    await db
      .update(tables.agentInstances)
      .set({ status: 'executing', currentTaskId: cancelled })
      .where(eq(tables.agentInstances.id, free));
    await store.parkTask({
      task: {
        tenantId: tenantId,
        agentInstanceId: free,
        taskId: cancelled,
        attemptId: cancelledAttempt,
      },
      detail: 'stopped: cancel_requested',
      cancel: true,
    });
    expect((await task(cancelled)).status).toBe('cancelled');
    expect(await agent(free)).toMatchObject({ status: 'idle', currentTaskId: null });
  });

  it('admits a queued task right after a conversation created it', async () => {
    const queued = await makeTask({
      status: 'queued',
      regions: [regionId],
      capabilities: ['server.metrics.read.v1'],
    });

    await store.admitQueued(tenantId);

    expect((await task(queued)).status).toBe('dispatching');
    expect(await agent(free)).toMatchObject({ status: 'queued', currentTaskId: queued });
  });

  /** An inbox message as a finished exchange leaves it: addressed, and already taken. */
  async function said(input: {
    agentId: string;
    taskId: string | null;
    text: string;
    kind?: string;
  }): Promise<string> {
    const id = newId();
    await db.insert(tables.taskInbox).values({
      id,
      tenantId,
      agentInstanceId: input.agentId,
      taskId: input.taskId,
      sessionId: null,
      kind: input.kind ?? 'suggestion',
      body: { text: input.text },
      claimedAt: new Date(),
    });
    return id;
  }

  it('shows a task turn only what was said to that task, not the agent’s other tasks or chats', async () => {
    await said({ agentId: busy, taskId: liveTask, text: '给这个任务的' });
    await said({ agentId: busy, taskId: 'some-other-task', text: '给别的任务的' });
    await said({ agentId: busy, taskId: null, text: '聊天里说过的' });

    const context = await store.loadTask({
      tenantId,
      agentInstanceId: busy,
      taskId: liveTask,
      attemptId: liveAttempt,
    });

    expect(context.history).toEqual([{ role: 'user', content: '给这个任务的' }]);
  });

  it('shows a conversation turn the conversation it belongs to, not the tasks the agent ran', async () => {
    await said({ agentId: free, taskId: null, text: '之前聊天时的回复', kind: 'assistant' });
    await said({ agentId: free, taskId: liveTask, text: '某个任务里的消息' });
    const current = await said({ agentId: free, taskId: null, text: '接着聊' });

    const context = await store.loadConversation({
      tenantId,
      agentInstanceId: free,
      id: current,
      kind: 'suggestion',
      body: '接着聊',
    });

    expect(context.history).toEqual([{ role: 'assistant', content: '之前聊天时的回复' }]);
  });

  /** The conversation records of one agent, oldest first. */
  async function assistantMessages(agentId: string) {
    const rows = await db
      .select({ body: tables.taskInbox.body })
      .from(tables.taskInbox)
      .where(
        and(
          eq(tables.taskInbox.tenantId, tenantId),
          eq(tables.taskInbox.agentInstanceId, agentId),
          eq(tables.taskInbox.kind, 'assistant'),
        ),
      )
      .orderBy(tables.taskInbox.createdAt);
    return rows.map((row) => row.body as { text?: string; origin?: string; task_status?: string });
  }

  it('reports a finished task back to the agent that asked for it, in its conversation', async () => {
    const asked = await makeTask({ status: 'running', createdBy: `agent:${free}` });
    const attempt = await makeAttempt(asked, busy);

    await store.finishTask({
      task: { tenantId, agentInstanceId: busy, taskId: asked, attemptId: attempt },
      status: 'succeeded',
      verdict: 'verified',
      result: { summary: 'CPU 27%，负载 [3.24, 4.04, 4.09]。' },
    });

    const messages = await assistantMessages(free);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.origin).toBe('task-result');
    expect(messages[0]?.task_status).toBe('succeeded');
    expect(messages[0]?.text).toContain(`任务「task ${asked.slice(0, 6)}」已完成`);
    expect(messages[0]?.text).toContain('CPU 27%');
  });

  it('tells the creator why a failed verification failed, including the worker’s answer', async () => {
    const asked = await makeTask({ status: 'running', createdBy: `agent:${free}` });
    const attempt = await makeAttempt(asked, busy);

    await store.finishTask({
      task: { tenantId, agentInstanceId: busy, taskId: asked, attemptId: attempt },
      status: 'failed',
      verdict: 'failed_verification',
      result: {
        summary: '内存已用量 5.64 GiB；内存总量该工具未返回。',
        reasons: '1 of 4 checks did not pass; check "answer_grounded" expected pass, got fail',
      },
    });

    const [message] = await assistantMessages(free);
    expect(message?.text).toContain('没有通过校验');
    expect(message?.text).toContain('answer_grounded');
    expect(message?.text).toContain('执行者的回答：');
    expect(message?.text).toContain('内存已用量 5.64 GiB');
  });

  it('says nothing about a task a person created: the task panel is where they look', async () => {
    const own = await makeTask({ status: 'running' });
    const attempt = await makeAttempt(own, busy);

    await store.finishTask({
      task: { tenantId, agentInstanceId: busy, taskId: own, attemptId: attempt },
      status: 'succeeded',
      verdict: 'verified',
      result: { summary: 'done' },
    });

    expect(await assistantMessages(free)).toHaveLength(0);
    expect(await assistantMessages(busy)).toHaveLength(0);
  });

  it('reports a task that was parked as blocked to the agent that asked for it', async () => {
    const asked = await makeTask({ status: 'running', createdBy: `agent:${free}` });
    const attempt = await makeAttempt(asked, busy);

    await store.parkTask({
      task: { tenantId, agentInstanceId: busy, taskId: asked, attemptId: attempt },
      detail: 'the turn hit its step limit',
      cancel: false,
    });

    const [message] = await assistantMessages(free);
    expect(message?.task_status).toBe('blocked');
    expect(message?.text).toContain('已置为受阻');
    expect(message?.text).toContain('step limit');
  });
});
