/**
 * Development seed (WH-SPEC-001 §52.2 cold start).
 *
 * Creates the smallest world that exercises every UI surface: a tenant, an owner, three regions of
 * different kinds, agents in different states, a running task with a timeline, and one approval
 * waiting for a human. Everything is synthetic — no real device, account or credential.
 *
 * Idempotent: re-running updates nothing and creates nothing twice, so it is safe as a dev fixture.
 *
 * Usage: WH_SEED_PASSWORD=... node --experimental-strip-types apps/server/scripts/seed.ts
 */

import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { EventStore, createDb, publishBatch, tables } from '@world-harness/events';
import { hashPassword } from '@world-harness/identity';
import { newId } from '@world-harness/protocol';
import { CORE_REGION_SEEDS } from '@world-harness/regions';

const url = process.env['WH_DB_URL'];
const password = process.env['WH_SEED_PASSWORD'];
if (url === undefined || password === undefined) {
  process.stderr.write('WH_DB_URL and WH_SEED_PASSWORD are required\n');
  process.exit(1);
}

const pool = new Pool({ connectionString: url, max: 2 });
const db = createDb(pool);

async function main(): Promise<void> {
  // --- tenant + owner -------------------------------------------------------
  const tenantSlug = 'dev-world';
  const existingTenant = await db.select().from(tables.tenants);
  let tenant = existingTenant.find((row) => row.slug === tenantSlug);

  if (tenant === undefined) {
    const id = newId();
    await db.insert(tables.tenants).values({
      id,
      slug: tenantSlug,
      displayName: 'Development World',
      status: 'active',
    });
    tenant = (await db.select().from(tables.tenants)).find((row) => row.id === id)!;
  }

  const users = await db.select().from(tables.users);
  let owner = users.find((row) => row.tenantId === tenant!.id && row.username === 'operator');
  if (owner === undefined) {
    const id = newId();
    await db.insert(tables.users).values({
      id,
      tenantId: tenant.id,
      username: 'operator',
      passwordHash: await hashPassword(password),
      displayName: 'Operator',
      role: 'owner',
      secondFactorEnabled: false,
      status: 'active',
    });
    owner = (await db.select().from(tables.users)).find((row) => row.id === id)!;
  }

  const tenantId = tenant.id;

  // --- regions --------------------------------------------------------------
  // Every current template becomes one core region instance. The three original operational
  // regions keep their hand-written slugs and health; the rest start degraded because no provider
  // bundle has been attached yet.
  const seedHealth: Readonly<Record<string, 'healthy' | 'degraded'>> = {
    'coding-primary': 'healthy',
    'server-prod': 'healthy',
    'phone-main': 'degraded',
  };
  const regionSpecs = CORE_REGION_SEEDS.map((seed) => ({
    slug: seed.slug,
    name: seed.displayName,
    kind: seed.kind,
    health: seedHealth[seed.slug] ?? ('degraded' as const),
  }));

  const existingRegions = await db.select().from(tables.regions);
  const regionIds: string[] = [];
  const regionIdBySlug = new Map<string, string>();

  for (const spec of regionSpecs) {
    const found = existingRegions.find(
      (row) => row.tenantId === tenantId && row.slug === spec.slug,
    );
    if (found !== undefined) {
      regionIds.push(found.id);
      regionIdBySlug.set(spec.slug, found.id);
      continue;
    }
    const id = newId();
    await db.insert(tables.regions).values({
      id,
      tenantId,
      slug: spec.slug,
      displayName: spec.name,
      kind: spec.kind,
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: spec.health,
    });
    regionIds.push(id);
    regionIdBySlug.set(spec.slug, id);
  }

  // --- agents ---------------------------------------------------------------
  const agentSpecs = [
    {
      slug: 'worker-coding',
      name: '编码助手',
      role: 'worker',
      status: 'executing',
      region: 'coding-primary',
    },
    {
      slug: 'worker-server',
      name: '运维值守',
      role: 'worker',
      status: 'reasoning',
      region: 'server-prod',
    },
    {
      slug: 'observer-watch',
      name: '观察员',
      role: 'observer',
      status: 'idle',
      region: 'environmental-perception',
    },
    {
      slug: 'manager-general',
      name: '管家',
      role: 'general_manager',
      status: 'sleeping',
      region: 'central-management',
    },
  ] as const;

  const existingDefs = await db.select().from(tables.agentDefinitions);
  const instanceIds: string[] = [];

  for (const spec of agentSpecs) {
    let definition = existingDefs.find(
      (row) => row.tenantId === tenantId && row.slug === spec.slug,
    );
    if (definition === undefined) {
      const id = newId();
      await db.insert(tables.agentDefinitions).values({
        id,
        tenantId,
        slug: spec.slug,
        displayName: spec.name,
        role: spec.role,
        status: 'active',
        currentVersion: 1,
      });
      await db.insert(tables.agentDefinitionVersions).values({
        agentDefinitionId: id,
        versionNo: 1,
        tenantId,
        role: spec.role,
        definition: { display_name: spec.name, model_policy: { profile_ref: 'default' } },
        publishedAt: new Date(),
        publishedBy: 'seed',
      });
      definition = (await db.select().from(tables.agentDefinitions)).find((row) => row.id === id)!;
    }

    const instances = await db.select().from(tables.agentInstances);
    const existing = instances.find((row) => row.agentDefinitionId === definition!.id);
    if (existing !== undefined) {
      instanceIds.push(existing.id);
      continue;
    }

    const id = newId();
    await db.insert(tables.agentInstances).values({
      id,
      tenantId,
      agentDefinitionId: definition.id,
      definitionVersion: 1,
      status: spec.status,
      currentTaskId: null,
      currentRegionId: spec.region === null ? null : regionIdBySlug.get(spec.region)!,
      lastHeartbeatAt: new Date(),
      lastProgressAt: spec.status === 'executing' ? new Date() : new Date(Date.now() - 6 * 60_000),
      currentStep: spec.status === 'executing' ? '正在运行测试套件' : null,
    });
    instanceIds.push(id);
  }

  // --- a task with a timeline and a presence session ------------------------
  const tasks = await db.select().from(tables.tasks);
  let task = tasks.find(
    (row) => row.tenantId === tenantId && row.title.startsWith('新增健康检查端点'),
  );

  if (task === undefined) {
    const taskId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: '新增健康检查端点与测试',
      goal: '新增 GET /health 返回构建信息，并补一个单元测试。',
      createdBy: owner.id,
      spec: {},
      status: 'running',
      priority: 2,
      currentAttemptId: null,
      queuedAt: new Date(Date.now() - 120_000),
      startedAt: new Date(Date.now() - 90_000),
      budget: { max_model_cost: 500 },
    });
    task = (await db.select().from(tables.tasks)).find((row) => row.id === taskId)!;

    await db.insert(tables.taskAttempts).values({
      id: newId(),
      tenantId,
      taskId: task.id,
      attemptNo: 1,
      agentInstanceId: instanceIds[0]!,
      status: 'running',
      superseded: false,
      startedAt: new Date(Date.now() - 90_000),
    });

    await db.insert(tables.presenceSessions).values({
      id: newId(),
      tenantId,
      agentInstanceId: instanceIds[0]!,
      taskId: task.id,
      regionId: regionIdBySlug.get('coding-primary')!,
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['code.task.execute.v1'],
      dataScope: {},
      policyVersion: 1,
      expiresAt: new Date(Date.now() + 15 * 60_000),
    });

    await db
      .update(tables.agentInstances)
      .set({ currentTaskId: task.id })
      .where(eq(tables.agentInstances.id, instanceIds[0]!));
  }

  // --- a finished task, so the review region has something to measure --------
  const finishedRows = await db.select().from(tables.tasks);
  const finished = finishedRows.find(
    (row) => row.tenantId === tenantId && row.title.startsWith('核对发布说明'),
  );

  if (finished === undefined) {
    const finishedId = newId();
    await db.insert(tables.tasks).values({
      id: finishedId,
      tenantId,
      title: '核对发布说明',
      goal: '逐项核对发布说明中的数字与来源。',
      createdBy: owner.id,
      spec: {},
      status: 'failed',
      priority: 2,
      spentModelMinor: 7,
      queuedAt: new Date(Date.now() - 3_600_000),
      startedAt: new Date(Date.now() - 3_500_000),
      finishedAt: new Date(Date.now() - 3_000_000),
    });

    // Two attempts: the first was superseded, the second failed — the retry count the review
    // region reports comes from real rows like these.
    await db.insert(tables.taskAttempts).values({
      id: newId(),
      tenantId,
      taskId: finishedId,
      attemptNo: 1,
      agentInstanceId: instanceIds[0]!,
      status: 'failed',
      superseded: true,
      startedAt: new Date(Date.now() - 3_500_000),
      finishedAt: new Date(Date.now() - 3_300_000),
      errorCode: 'EXECUTION_TIMEOUT',
    });
    await db.insert(tables.taskAttempts).values({
      id: newId(),
      tenantId,
      taskId: finishedId,
      attemptNo: 2,
      agentInstanceId: instanceIds[0]!,
      status: 'failed',
      startedAt: new Date(Date.now() - 3_200_000),
      finishedAt: new Date(Date.now() - 3_000_000),
      errorCode: 'VERIFICATION_FAILED',
    });
  }

  // --- one published and one pending outbox row, so the DR drill compares real state ---
  // Appending through the store (not a raw insert) is what creates outbox entries; publishing one
  // of them leaves a `published`/`pending` split the drill can compare across a restore.
  const outboxRows = await db
    .select({ id: tables.outbox.id })
    .from(tables.outbox)
    .where(eq(tables.outbox.tenantId, tenantId));

  if (outboxRows.length === 0) {
    for (const label of ['drill-published', 'drill-pending'] as const) {
      await db.transaction(async (tx) => {
        const store = new EventStore(tx);
        await store.append(
          {
            tenant_id: tenantId,
            event_type: 'task.progress',
            occurred_at: new Date().toISOString(),
            received_at: new Date().toISOString(),
            source: { kind: 'system', id: 'seed' },
            // Its own aggregate: the seeded timeline was written with raw inserts, so appending to
            // the same stream would collide on (aggregate, sequence).
            subject: { kind: 'drill', id: 'seed-drill' },
            data: { seed: label },
            sensitivity: 'internal',
          },
          newId(),
        );
      });
    }
    // Publish exactly one row: the other stays pending, which is the interesting case.
    await publishBatch(db, { deliver: async () => undefined }, { tenantId, batchSize: 1 });
  }

  // --- timeline events ------------------------------------------------------
  const existingEvents = await db.select().from(tables.events);
  const alreadyHasEvents = existingEvents.some((row) => row.taskId === task!.id);

  if (!alreadyHasEvents) {
    await db.insert(tables.events).values([
      {
        eventId: newId(),
        tenantId,
        eventType: 'task.queued',
        eventVersion: 1,
        specVersion: '1.0',
        aggregateType: 'task',
        aggregateId: task.id,
        sequence: 1,
        occurredAt: new Date(Date.now() - 120_000),
        receivedAt: new Date(Date.now() - 120_000),
        recordedAt: new Date(Date.now() - 120_000),
        sourceKind: 'system',
        sourceId: 'scheduler',
        subjectKind: 'task',
        subjectId: task.id,
        taskId: task.id,
        sensitivity: 'internal',
        data: { priority: 2 },
      },
      {
        eventId: newId(),
        tenantId,
        eventType: 'task.started',
        eventVersion: 1,
        specVersion: '1.0',
        aggregateType: 'task',
        aggregateId: task.id,
        sequence: 2,
        occurredAt: new Date(Date.now() - 90_000),
        receivedAt: new Date(Date.now() - 90_000),
        recordedAt: new Date(Date.now() - 90_000),
        sourceKind: 'agent',
        sourceId: instanceIds[0]!,
        subjectKind: 'task',
        subjectId: task.id,
        agentInstanceId: instanceIds[0]!,
        taskId: task.id,
        sensitivity: 'internal',
        data: { attempt_no: 1 },
      },
      {
        eventId: newId(),
        tenantId,
        eventType: 'tool.finished',
        eventVersion: 1,
        specVersion: '1.0',
        aggregateType: 'task',
        aggregateId: task.id,
        sequence: 3,
        occurredAt: new Date(Date.now() - 40_000),
        receivedAt: new Date(Date.now() - 40_000),
        recordedAt: new Date(Date.now() - 40_000),
        sourceKind: 'region',
        sourceId: regionIdBySlug.get('coding-primary')!,
        subjectKind: 'task',
        subjectId: task.id,
        taskId: task.id,
        regionId: regionIdBySlug.get('coding-primary')!,
        sensitivity: 'internal',
        data: { capability: 'code.task.execute.v1', provider_status: 'succeeded', evidence: 'E1' },
      },
    ]);
  }

  // --- one approval waiting on a human --------------------------------------
  const approvals = await db.select().from(tables.approvals);
  const hasOpen = approvals.some(
    (row) => row.tenantId === tenantId && row.status === 'awaiting_user',
  );
  // The fixed attempt key is stable across re-runs. Even after a human approved it, inserting a
  // second approval for the same attempt would violate the one-open-approval guarantee.
  const hasDevApproval = approvals.some(
    (row) => row.tenantId === tenantId && row.taskAttemptId === 'attempt-dev',
  );

  if (!hasOpen && !hasDevApproval) {
    await db.insert(tables.approvals).values({
      id: newId(),
      tenantId,
      taskId: task.id,
      taskAttemptId: 'attempt-dev',
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: 'sha256:dev-preview-hash',
      preview: { unit: 'nginx', window: '维护窗口', impact: '约 502 毫秒的短暂中断' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: 'agent:worker-server',
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });
  }

  // --- inbox messages -------------------------------------------------------
  const inbox = await db.select().from(tables.taskInbox);
  if (!inbox.some((row) => row.tenantId === tenantId)) {
    await db.insert(tables.taskInbox).values([
      {
        id: newId(),
        tenantId,
        agentInstanceId: instanceIds[0]!,
        taskId: task.id,
        sessionId: null,
        kind: 'query',
        body: { text: '测试跑得怎么样了？', from: owner.id },
        claimedAt: new Date(),
      },
      {
        id: newId(),
        tenantId,
        agentInstanceId: instanceIds[0]!,
        taskId: task.id,
        sessionId: null,
        kind: 'suggestion',
        body: { text: '再断言响应里有 build 字段。', from: owner.id },
        claimedAt: null,
      },
    ]);
  }

  process.stdout.write(
    `seed ok: tenant=${tenantId} regions=${regionIds.length} agents=${instanceIds.length}\n`,
  );
}

await main();
await pool.end();
