/**
 * API groups added by the §29.2 audit (catalogue, archive, data, nodes, migrations, layout).
 *
 * These run through Fastify's real request pipeline against PostgreSQL. The point is not to
 * re-test every domain function; it is to prove each group is actually routed, authenticated,
 * tenant-scoped and wired to its state machine.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';

import { newId } from '@world-harness/protocol';
import { BUILTIN_CAPABILITIES } from '@world-harness/capabilities';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';
import { loadConfig } from '@world-harness/kernel';
import { FilesystemBlobStore, storeArtifact } from '@world-harness/artifacts';

import { buildServer, ensureBootstrap } from './main.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const OWNER_PASSWORD = ['test', 'only', 'owner', 'passphrase'].join('-');

describe.skipIf(!hasTestDatabase)('§29.2 API groups', () => {
  let pool: Pool;
  let db: Db;
  let app: FastifyInstance;
  let tenantId: string;
  let regionId: string;
  let nodeId: string;
  let targetNodeId: string;
  let config: ReturnType<typeof loadConfig>;
  let tenantSlug: string;
  const createdTenants: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    config = loadConfig({
      NODE_ENV: 'development',
      WH_DB_HOST: '127.0.0.1',
      WH_DB_NAME: 'world_harness_test',
      WH_DB_USER: 'wh_owner',
      WH_DB_PASSWORD: OWNER_PASSWORD,
      WH_SESSION_SECRET: ['session', 'secret', 'value', 'x'.repeat(20)].join('-'),
    });
    app = await buildServer({ config, pool, db });
    await app.ready();
  });

  afterAll(async () => {
    for (const id of createdTenants) await cleanTenant(db, id);
    await app.close();
    await pool.end();
  });

  beforeEach(async () => {
    // A unique tenant per test removes every cross-test cleanup race: no test can delete a
    // session or user that another request is still using.
    const boot = await ensureBootstrap(db, {
      tenantSlug: `test-tenant-read-api-${newId().slice(-8)}`,
      username: 'owner',
      password: OWNER_PASSWORD,
    });
    tenantId = boot.tenantId;
    tenantSlug = (await db.select().from(tables.tenants).where(eq(tables.tenants.id, tenantId)))[0]!
      .slug;
    createdTenants.push(tenantId);

    regionId = newId();
    nodeId = newId();
    targetNodeId = newId();

    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${newId().slice(-8)}`,
      displayName: 'Read API region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    await db.insert(tables.regionVersions).values({
      regionId,
      versionNo: 1,
      tenantId,
      bundle: { capacity: { workers: 1 } },
    });

    for (const [id, slug] of [
      [nodeId, 'node-source'],
      [targetNodeId, 'node-target'],
    ] as const) {
      await db.insert(tables.nodes).values({
        id,
        tenantId,
        slug: `${slug}-${id.slice(0, 6)}`,
        hostname: `${slug}.example.test`,
        os: 'linux',
        arch: 'x86_64',
        agentVersion: '1.0.0',
        status: 'active',
        online: true,
        lastHeartbeatAt: new Date(),
      });
    }
  });

  async function login(username = 'owner'): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username, password: OWNER_PASSWORD, tenant: tenantSlug },
    });
    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((item) => item.name === 'wh_session');
    expect(cookie).toBeDefined();
    return `${cookie!.name}=${cookie!.value}`;
  }

  it('requires a session for the catalogue and serves the schema index', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/capabilities' })).statusCode).toBe(401);

    const cookie = await login();
    const schemas = await app.inject({
      method: 'GET',
      url: '/api/v1/schemas',
      headers: { cookie },
    });
    expect(schemas.statusCode).toBe(200);
    expect(schemas.json<{ schemas: string[] }>().schemas).toEqual(
      expect.arrayContaining([
        'EventEnvelope',
        'RegionBlueprint',
        'Verification',
        'RegionMigration',
      ]),
    );

    const blueprint = await app.inject({
      method: 'GET',
      url: '/api/v1/schemas/RegionBlueprint',
      headers: { cookie },
    });
    expect(blueprint.statusCode).toBe(200);
    expect(blueprint.json()).toMatchObject({ name: 'RegionBlueprint' });
  });

  it('serves the built-in capability catalogue and empty optional data surfaces', async () => {
    const cookie = await login();
    const templates = await app.inject({
      method: 'GET',
      url: '/api/v1/regions/templates',
      headers: { cookie },
    });
    expect(templates.statusCode).toBe(200);
    expect(templates.json()).toMatchObject({ problems: [] });
    expect(templates.json<{ templates: unknown[] }>().templates).toHaveLength(21);
    expect(templates.json()).toMatchObject({
      current_template_count: 17,
      retained_template_count: 4,
    });

    for (const url of [
      '/api/v1/models/providers',
      '/api/v1/models/profiles',
      '/api/v1/models/requests',
      '/api/v1/capabilities',
      '/api/v1/capabilities/providers',
      '/api/v1/observations',
      '/api/v1/observations/candidates',
      '/api/v1/archive/events',
      '/api/v1/memories',
      '/api/v1/knowledge',
      '/api/v1/artifacts',
      '/api/v1/verifications',
      '/api/v1/policies/decisions',
      '/api/v1/nodes',
      '/api/v1/world/layout',
      '/api/v1/operations/daily-check',
      '/api/v1/operations/weekly-check',
      '/api/v1/metrics',
      '/api/v1/alerts',
    ]) {
      const response = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
    }

    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/v1/capabilities',
      headers: { cookie },
    });
    expect(capabilities.json<{ capabilities: unknown[] }>().capabilities).toHaveLength(
      BUILTIN_CAPABILITIES.length,
    );

    const usage = await app.inject({
      method: 'GET',
      url: '/api/v1/models/usage',
      headers: { cookie },
    });
    expect(usage.json()).toMatchObject({ usage: { modelRequests: 0 } });
  });

  it('proposes a memory and exposes it in the archive', async () => {
    const cookie = await login();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/memories',
      headers: { cookie },
      payload: {
        scope: 'task',
        owner_id: 'task-1',
        kind: 'episodic',
        content: 'The synthetic feed returned two pages.',
        source_refs: ['task:task-1'],
      },
    });
    expect(created.statusCode, created.body).toBe(201);

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/memories',
      headers: { cookie },
    });
    expect(listed.json<{ memories: unknown[] }>().memories).toHaveLength(1);

    const archive = await app.inject({
      method: 'GET',
      url: '/api/v1/archive/events?event_type=memory.proposed',
      headers: { cookie },
    });
    expect(archive.json<{ events: unknown[] }>().events).toHaveLength(1);
  });

  it('exposes data inventory, a confirmed export and memory lineage', async () => {
    const cookie = await login();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/memories',
      headers: { cookie },
      payload: {
        scope: 'task',
        owner_id: 'task-lineage',
        kind: 'semantic',
        content: 'Lineage fixture for the data governance endpoint.',
        source_refs: ['task:task-lineage', 'artifact:artifact-lineage'],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const memoryId = created.json<{ memory: { id: string } }>().memory.id;

    const inventory = await app.inject({
      method: 'GET',
      url: '/api/v1/data/inventory',
      headers: { cookie },
    });
    expect(inventory.statusCode, inventory.body).toBe(200);
    expect(inventory.json()).toMatchObject({
      inventory: { vault_material_included: false, counts: { memories: 1 } },
    });

    const refused = await app.inject({
      method: 'GET',
      url: '/api/v1/data/export',
      headers: { cookie },
    });
    expect(refused.statusCode).toBe(400);

    const exported = await app.inject({
      method: 'GET',
      url: '/api/v1/data/export?confirm=export-all',
      headers: { cookie },
    });
    expect(exported.statusCode, exported.body).toBe(200);
    const body = exported.json<{
      export: { format: string; manifest: { excludes: string[] }; data: { memories: unknown[] } };
    }>().export;
    expect(body.format).toBe('wh-data-export/1');
    expect(body.manifest.excludes.join(' ')).toContain('vault');
    expect(body.data.memories).toHaveLength(1);

    const lineage = await app.inject({
      method: 'GET',
      url: `/api/v1/data/lineage/memory/${memoryId}`,
      headers: { cookie },
    });
    expect(lineage.statusCode, lineage.body).toBe(200);
    expect(lineage.json()).toMatchObject({
      lineage: { type: 'memory', sources: ['task:task-lineage', 'artifact:artifact-lineage'] },
    });
  });

  it('routes account deletion previews, confirmation binding and cross-region transfer approval', async () => {
    const cookie = await login();
    const targetId = newId();
    const secondOwnerId = newId();
    const { hashPassword } = await import('@world-harness/identity');
    await db.insert(tables.users).values([
      {
        id: targetId,
        tenantId,
        username: 'deletion-target',
        passwordHash: await hashPassword(OWNER_PASSWORD),
        displayName: 'Deletion target',
        role: 'operator',
      },
      {
        id: secondOwnerId,
        tenantId,
        username: 'second-owner',
        passwordHash: await hashPassword(OWNER_PASSWORD),
        displayName: 'Second owner',
        role: 'owner',
      },
    ]);
    const deletion = await app.inject({
      method: 'POST',
      url: '/api/v1/data/deletion-requests',
      headers: { cookie },
      payload: { target_user_id: targetId },
    });
    expect(deletion.statusCode, deletion.body).toBe(201);
    const { request_id: deletionId, preview } = deletion.json<{
      request_id: string;
      preview: { confirmation_hash: string };
    }>();
    const wrong = await app.inject({
      method: 'POST',
      url: `/api/v1/data/deletion-requests/${deletionId}/execute`,
      headers: { cookie },
      payload: { confirmation_hash: 'forged' },
    });
    expect(wrong.statusCode).toBe(400);
    const executed = await app.inject({
      method: 'POST',
      url: `/api/v1/data/deletion-requests/${deletionId}/execute`,
      headers: { cookie },
      payload: { confirmation_hash: preview.confirmation_hash },
    });
    expect(executed.statusCode, executed.body).toBe(200);

    const targetRegion = newId();
    await db.insert(tables.regions).values({
      id: targetRegion,
      tenantId,
      slug: `transfer-${targetRegion.slice(0, 8)}`,
      displayName: 'Transfer target',
      kind: 'virtual',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    const blobRoot = await mkdtemp(join(tmpdir(), 'wh-api-transfer-'));
    const artifact = await db.transaction((tx) =>
      storeArtifact(tx, new FilesystemBlobStore(blobRoot), {
        tenantId,
        createdBy: secondOwnerId,
        bytes: new TextEncoder().encode('synthetic shared report'),
        mediaType: 'text/plain',
        sensitivity: 'private',
      }),
    );
    const transfer = await app.inject({
      method: 'POST',
      url: '/api/v1/data/transfers',
      headers: { cookie },
      payload: {
        artifact_id: artifact.id,
        from_region_id: regionId,
        to_region_id: targetRegion,
        purpose: 'review synthetic evidence',
      },
    });
    expect(transfer.statusCode, transfer.body).toBe(201);
    const transferId = transfer.json<{ transfer: { id: string } }>().transfer.id;
    const selfApproved = await app.inject({
      method: 'POST',
      url: `/api/v1/data/transfers/${transferId}/approve`,
      headers: { cookie },
    });
    expect(selfApproved.statusCode).toBe(403);
    const secondCookie = await login('second-owner');
    const approved = await app.inject({
      method: 'POST',
      url: `/api/v1/data/transfers/${transferId}/approve`,
      headers: { cookie: secondCookie },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const completed = await app.inject({
      method: 'POST',
      url: `/api/v1/data/transfers/${transferId}/complete`,
      headers: { cookie: secondCookie },
    });
    expect(completed.json()).toMatchObject({
      reference: { artifact_ref: artifact.id, to_region_id: targetRegion },
    });
  });

  it('drafts, publishes and lists knowledge', async () => {
    const cookie = await login();
    const drafted = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge',
      headers: { cookie },
      payload: {
        slug: 'synthetic-sop',
        title: 'Synthetic SOP',
        body: 'This is a synthetic procedure used only by the test suite.',
        source_refs: ['fixture:1'],
      },
    });
    expect(drafted.statusCode, drafted.body).toBe(201);
    const knowledgeId = drafted.json<{ item: { id: string } }>().item.id;

    const published = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/${knowledgeId}/publish`,
      headers: { cookie },
      payload: { sources_checked: true },
    });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json()).toMatchObject({ item: { status: 'published' } });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/knowledge',
      headers: { cookie },
    });
    expect(listed.json<{ items: unknown[] }>().items).toHaveLength(1);
  });

  it('drives a tool operation through its state machine and refuses a skip', async () => {
    const cookie = await login();
    const begin = await app.inject({
      method: 'POST',
      url: '/api/v1/tools/operations',
      headers: { cookie },
      payload: {
        attempt_id: 'attempt-1',
        capability_id: 'server.metrics.read.v1',
        idempotency_key: 'idem-1',
        input_hash: 'hash-1',
      },
    });
    expect(begin.statusCode, begin.body).toBe(201);
    const operationId = begin.json<{ operation: { operation_id: string } }>().operation
      .operation_id;

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/tools/operations',
      headers: { cookie },
      payload: {
        attempt_id: 'attempt-1',
        capability_id: 'server.metrics.read.v1',
        idempotency_key: 'idem-1',
        input_hash: 'hash-1',
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ replayed: true });

    const skip = await app.inject({
      method: 'POST',
      url: `/api/v1/tools/operations/${operationId}/advance`,
      headers: { cookie },
      payload: { to_stage: 'succeeded' },
    });
    expect(skip.statusCode).toBe(400);

    const stages = ['validated', 'authorized', 'lease_pending', 'leased', 'dispatched', 'running'];
    for (const stage of stages) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/tools/operations/${operationId}/advance`,
        headers: { cookie },
        payload: { to_stage: stage },
      });
      expect(response.statusCode, `${stage}: ${response.body}`).toBe(200);
    }

    const unknown = await app.inject({
      method: 'POST',
      url: `/api/v1/tools/operations/${operationId}/advance`,
      headers: { cookie },
      payload: { to_stage: 'unknown' },
    });
    expect(unknown.statusCode, unknown.body).toBe(200);

    const reconciled = await app.inject({
      method: 'POST',
      url: `/api/v1/tools/operations/${operationId}/reconcile`,
      headers: { cookie },
      payload: { outcome: 'succeeded', evidence: { source: 'provider status' } },
    });
    expect(reconciled.statusCode, reconciled.body).toBe(200);
    expect(reconciled.json()).toMatchObject({ operation: { status: 'succeeded' } });
  });

  it('enrols a node, accepts its heartbeat, lists it and refuses it after revocation', async () => {
    const cookie = await login();

    const tokenResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/nodes/enrolment-tokens',
      headers: { cookie },
      payload: { ttl_seconds: 300 },
    });
    expect(tokenResponse.statusCode).toBe(201);
    const token = tokenResponse.json<{ token: string }>().token;

    const enrolled = await app.inject({
      method: 'POST',
      url: '/api/v1/nodes/enrol',
      payload: {
        token,
        slug: 'node-enrolled',
        hostname: 'node-enrolled.example.test',
        os: 'linux',
        arch: 'x86_64',
        agent_version: '1.0.0',
        capabilities: [{ name: 'server.metrics.read.v1', major: 1 }],
      },
    });
    expect(enrolled.statusCode, enrolled.body).toBe(201);
    const identity = enrolled.json<{ nodeId: string; credential: string }>();

    const heartbeat = await app.inject({
      method: 'POST',
      url: '/api/v1/nodes/heartbeat',
      payload: {
        nodeId: identity.nodeId,
        credential: identity.credential,
        occurredAt: new Date().toISOString(),
        summary: { cpuPercent: 12, runningTasks: 0 },
      },
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);
    expect(heartbeat.json()).toMatchObject({ accepted: true });

    const listed = await app.inject({ method: 'GET', url: '/api/v1/nodes', headers: { cookie } });
    expect(
      listed
        .json<{ nodes: { node_id: string }[] }>()
        .nodes.some((node) => node.node_id === identity.nodeId),
    ).toBe(true);

    const commandResult = await app.inject({
      method: 'POST',
      url: '/api/v1/nodes/command-result',
      payload: {
        nodeId: identity.nodeId,
        credential: identity.credential,
        commandId: 'command-1',
        status: 'succeeded',
      },
    });
    expect(commandResult.statusCode, commandResult.body).toBe(200);
    expect(commandResult.json()).toMatchObject({ accepted: true });

    const revoked = await app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${identity.nodeId}/revoke`,
      headers: { cookie },
      payload: { reason: 'test revocation' },
    });
    expect(revoked.statusCode).toBe(200);

    const after = await app.inject({
      method: 'POST',
      url: '/api/v1/nodes/heartbeat',
      payload: {
        node_id: identity.nodeId,
        credential: identity.credential,
        occurred_at: new Date().toISOString(),
      },
    });
    expect(after.statusCode).toBe(403);
    expect(after.json()).toMatchObject({ error: { code: 'NODE_REVOKED' } });
  });

  it('requests and advances a region migration over HTTP', async () => {
    const cookie = await login();
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/${regionId}/migrations`,
      headers: { cookie },
      payload: {
        to_node_id: targetNodeId,
        from_node_id: nodeId,
        plan: {
          maintenance_window: '2026-12-03T02:00:00Z/2026-12-03T03:00:00Z',
          data_plan: 'snapshot, transfer, verify, cut over',
          read_only_during_transfer: true,
        },
        reason: 'hardware maintenance',
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const migrationId = created.json<{ migration: { migration_id: string } }>().migration
      .migration_id;

    const listed = await app.inject({
      method: 'GET',
      url: `/api/v1/regions/${regionId}/migrations`,
      headers: { cookie },
    });
    expect(listed.json<{ migrations: unknown[] }>().migrations).toHaveLength(1);

    const advanced = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/migrations/${migrationId}/advance`,
      headers: { cookie },
      payload: { to_stage: 'validating' },
    });
    expect(advanced.statusCode, advanced.body).toBe(200);
    expect(advanced.json()).toMatchObject({ migration: { stage: 'validating' } });
  });

  it('saves, reads and resets the personal world layout without touching the projection', async () => {
    const cookie = await login();
    const save = await app.inject({
      method: 'PUT',
      url: '/api/v1/world/layout',
      headers: { cookie },
      payload: {
        regions: [{ region_id: regionId, x: 12, y: 34 }],
        viewport: { zoom: 1.2 },
      },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ layout: { layout_version: 1 } });

    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/world/layout',
      headers: { cookie },
    });
    expect(read.json()).toMatchObject({
      layout: { layout_version: 1, regions: [{ region_id: regionId, x: 12, y: 34 }] },
      source: 'saved',
    });

    const stale = await app.inject({
      method: 'PUT',
      url: '/api/v1/world/layout',
      headers: { cookie },
      payload: { regions: [], expected_version: 99 },
    });
    expect(stale.statusCode).toBe(409);

    const reset = await app.inject({
      method: 'DELETE',
      url: '/api/v1/world/layout',
      headers: { cookie },
    });
    expect(reset.json()).toMatchObject({ reset: true });

    const after = await app.inject({
      method: 'GET',
      url: '/api/v1/world/layout',
      headers: { cookie },
    });
    expect(after.json()).toMatchObject({ layout: null, source: 'generated_default' });
  });

  it('admits, starts, progresses and completes a task with a real worker agent', async () => {
    const cookie = await login();
    const definitionId = newId();
    const instanceId = newId();
    const taskId = newId();

    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: `worker-${definitionId.slice(-6)}`,
      displayName: 'Synthetic worker',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentInstances).values({
      id: instanceId,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'idle',
    });
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'Synthetic task',
      goal: 'Exercise the task execution API',
      createdBy: 'user:test',
      spec: { task_spec_version: 1 },
      status: 'queued',
      allowedRegions: [regionId],
      allowedCapabilities: [],
      priority: 0,
      queuedAt: new Date(),
    });

    const admitted = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/admit`,
      headers: { cookie },
    });
    expect(admitted.statusCode, admitted.body).toBe(200);
    expect(admitted.json()).toMatchObject({ decision: { admitted: true } });

    const started = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/start`,
      headers: { cookie },
    });
    expect(started.statusCode, started.body).toBe(200);

    const progress = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/progress`,
      headers: { cookie },
      payload: { step: 'collecting', summary: 'one page read' },
    });
    expect(progress.statusCode, progress.body).toBe(200);

    const completed = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/complete`,
      headers: { cookie },
      payload: { status: 'succeeded', result: { summary: 'done' } },
    });
    expect(completed.statusCode, completed.body).toBe(200);

    const task = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(task[0]?.status).toBe('succeeded');
    const agent = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    expect(agent[0]).toMatchObject({ status: 'idle', currentTaskId: null });

    const archive = await app.inject({
      method: 'GET',
      url: '/api/v1/archive/events?event_type=task.completed',
      headers: { cookie },
    });
    expect(archive.json<{ events: unknown[] }>().events).toHaveLength(1);
  });

  it('blocks admission while a dependency is not terminal', async () => {
    const cookie = await login();
    const definitionId = newId();
    const instanceId = newId();
    const parentId = newId();
    const childId = newId();

    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: `worker-${definitionId.slice(-6)}`,
      displayName: 'Synthetic worker',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentInstances).values({
      id: instanceId,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'idle',
    });
    for (const [id, title, status] of [
      [parentId, 'Parent task', 'queued'],
      [childId, 'Child task', 'queued'],
    ] as const) {
      await db.insert(tables.tasks).values({
        id,
        tenantId,
        title,
        goal: `Goal for ${title}`,
        createdBy: 'user:test',
        spec: { task_spec_version: 1 },
        status,
        allowedRegions: [regionId],
        allowedCapabilities: [],
        queuedAt: new Date(),
      });
    }
    await db.insert(tables.taskDependencies).values({
      tenantId,
      taskId: childId,
      dependsOnTaskId: parentId,
    });

    const blocked = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${childId}/admit`,
      headers: { cookie },
    });
    expect(blocked.statusCode, blocked.body).toBe(200);
    expect(blocked.json()).toMatchObject({
      decision: { admitted: false, reason: 'dependency_unmet' },
    });
  });

  it('records a verification with structured checks', async () => {
    const cookie = await login();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/verifications',
      headers: { cookie },
      payload: {
        task_id: 'task-1',
        attempt_id: 'attempt-1',
        criteria_version: 2,
        required_grade: 'E1',
        evidence: [
          {
            grade: 'E1',
            source: 'provider:receipt',
            ref: 'receipt:1',
            observedAt: new Date().toISOString(),
          },
        ],
        checks: [
          {
            name: 'unit is active',
            expected: 'active',
            actual: 'active',
            passed: true,
          },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ verification: { conclusion: 'passed' } });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/verifications',
      headers: { cookie },
    });
    expect(listed.json<{ verifications: unknown[] }>().verifications).toHaveLength(1);
  });

  it('issues a scoped artifact download grant and serves the bytes once', async () => {
    const cookie = await login();
    const bytes = new TextEncoder().encode('synthetic artifact body');
    const blobStore = new FilesystemBlobStore(config.artifacts.localDir);
    const artifact = await withTransaction(pool, async (_tx, client) =>
      storeArtifact(createTx(client), blobStore, {
        tenantId,
        bytes,
        mediaType: 'text/plain',
        createdBy: 'test',
        sensitivity: 'internal',
      }),
    );

    const grant = await app.inject({
      method: 'POST',
      url: `/api/v1/artifacts/${artifact.id}/download-grant`,
      headers: { cookie },
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const url = grant.json<{ url: string }>().url;

    const downloaded = await app.inject({ method: 'GET', url });
    expect(downloaded.statusCode, downloaded.body).toBe(200);
    expect(downloaded.headers['content-type']).toContain('text/plain');
    expect(downloaded.rawPayload.toString()).toBe('synthetic artifact body');

    const metadata = await app.inject({
      method: 'GET',
      url: `/api/v1/artifacts/${artifact.id}`,
      headers: { cookie },
    });
    expect(metadata.json()).toMatchObject({
      artifact: { content_hash: artifact.contentHash },
      content_included: false,
    });
  });

  it('records a policy decision when an approval is decided', async () => {
    const cookie = await login();
    const approvalId = newId();
    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId: 'task-1',
      taskAttemptId: 'attempt-1',
      capabilityName: 'payment.recharge.execute.v1',
      risk: 'R3',
      proposalHash: `sha256:${'a'.repeat(64)}`,
      preview: { amount: 50, currency: 'CNY' },
      policyVersion: 3,
      status: 'awaiting_user',
      requestedBy: 'agent:requester',
      expiresAt: new Date(Date.now() + 600_000),
    });

    const decided = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/decide`,
      headers: { cookie },
      payload: { decision: 'approve' },
    });
    expect(decided.statusCode, decided.body).toBe(200);

    const decisions = await app.inject({
      method: 'GET',
      url: '/api/v1/policies/decisions?action=approval.decide',
      headers: { cookie },
    });
    const rows = decisions.json<{ decisions: { decision: string; reason: string }[] }>().decisions;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]).toMatchObject({ decision: 'allow' });
  });

  it('reports the daily operational check with explicit unknowns', async () => {
    const cookie = await login();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/operations/daily-check',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const report = response.json<{
      report: { checks: { name: string; status: string }[]; summary: Record<string, number> };
    }>().report;
    expect(report.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining(['outbox_backlog', 'nodes_offline', 'database_backup']),
    );
    expect(report.summary.unknown).toBeGreaterThan(0);
  });

  it('creates a draft agent definition, then publishes immutable versions', async () => {
    const cookie = await login();
    const slug = `audit-agent-${newId().slice(-8)}`;
    const definition = {
      display_name: '审计智能体',
      role: 'worker' as const,
      model_policy: { profile_ref: 'dev-profile' },
      memory_policy: { read_scopes: ['task'], write_scope: 'task' },
      budget_policy: { max_steps: 12 },
    };

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/definitions',
      headers: { cookie },
      payload: { slug, definition },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<{
      definition: { id: string; status: string; current_version: number };
    }>().definition;
    expect(draft).toMatchObject({ status: 'draft', current_version: 0 });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/definitions/${draft.id}`,
      headers: { cookie },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      definition: { id: draft.id, current_version: 0 },
      draft: { display_name: '审计智能体' },
      published: [],
    });

    const published = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/definitions/${draft.id}/publish`,
      headers: { cookie },
      payload: {},
    });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json()).toMatchObject({
      definition: { id: draft.id, status: 'active', current_version: 1 },
    });

    const changed = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/definitions/${draft.id}/publish`,
      headers: { cookie },
      payload: { definition: { ...definition, display_name: '审计智能体 v2' } },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json()).toMatchObject({ definition: { current_version: 2 } });

    const versions = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/definitions/${draft.id}`,
      headers: { cookie },
    });
    expect(
      versions.json<{
        published: { version_no: number; definition: { display_name: string } }[];
      }>().published,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          version_no: 1,
          definition: expect.objectContaining({ display_name: '审计智能体' }),
        }),
        expect.objectContaining({
          version_no: 2,
          definition: expect.objectContaining({ display_name: '审计智能体 v2' }),
        }),
      ]),
    );

    const events = await db
      .select()
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId));
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(['agent.definition_created', 'agent.definition_published']),
    );
  });

  it('pauses and resumes an agent instance through the control API', async () => {
    const cookie = await login();
    const definition = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/definitions',
      headers: { cookie },
      payload: {
        slug: `pause-agent-${newId().slice(-8)}`,
        definition: {
          display_name: '可暂停智能体',
          role: 'worker',
          model_policy: { profile_ref: 'dev-profile' },
          memory_policy: { read_scopes: ['task'], write_scope: 'task' },
          budget_policy: { max_steps: 3 },
        },
      },
    });
    expect(definition.statusCode, definition.body).toBe(201);
    const definitionId = definition.json<{ definition: { id: string } }>().definition.id;
    await app.inject({
      method: 'POST',
      url: `/api/v1/agents/definitions/${definitionId}/publish`,
      headers: { cookie },
      payload: {},
    });

    const instanceId = newId();
    await db.insert(tables.agentInstances).values({
      id: instanceId,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'idle',
    });

    const paused = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${instanceId}/pause`,
      headers: { cookie },
      payload: { reason: 'operator pause' },
    });
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json()).toMatchObject({ agent: { status: 'paused' } });

    const resumed = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${instanceId}/resume`,
      headers: { cookie },
    });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json()).toMatchObject({ agent: { status: 'idle' } });
  });

  it('creates a task only with a valid spec, budget and idempotency key', async () => {
    const cookie = await login();
    const payload = {
      title: '核对发布说明',
      goal: '逐项核对发布说明中的数字与来源。',
      allowed_regions: [regionId],
      allowed_capabilities: ['code.task.execute.v1'],
      completion_criteria: ['每个数字都有来源'],
      budget: { max_model_cost: 100, max_steps: 5 },
      idempotency_key: `task-key-${newId().slice(-8)}`,
      idempotency_window_seconds: 600,
    };

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { cookie },
      payload,
    });
    expect(created.statusCode, created.body).toBe(201);
    const task = created.json<{
      task: { taskId: string; status: string; deduplicated: boolean };
    }>().task;
    expect(task).toMatchObject({ status: 'queued', deduplicated: false });

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { cookie },
      payload,
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({
      task: { taskId: task.taskId, deduplicated: true },
    });

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { cookie },
      payload: { ...payload, goal: '另一个目标' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { cookie },
      payload: { ...payload, completion_criteria: [] },
    });
    expect(invalid.statusCode).toBe(400);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${task.taskId}`,
      headers: { cookie },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json<{ timeline: { type: string }[] }>().timeline.map((row) => row.type)).toEqual(
      expect.arrayContaining(['task.proposed', 'task.queued']),
    );
  });

  it('enters a region, reports capacity, and records the leave event', async () => {
    const cookie = await login();
    const definition = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/definitions',
      headers: { cookie },
      payload: {
        slug: `presence-agent-${newId().slice(-8)}`,
        definition: {
          display_name: '区域观察员',
          role: 'worker',
          model_policy: { profile_ref: 'dev-profile' },
          memory_policy: { read_scopes: ['task'], write_scope: 'task' },
          budget_policy: { max_steps: 3 },
        },
      },
    });
    expect(definition.statusCode, definition.body).toBe(201);
    const definitionId = definition.json<{ definition: { id: string } }>().definition.id;
    await app.inject({
      method: 'POST',
      url: `/api/v1/agents/definitions/${definitionId}/publish`,
      headers: { cookie },
      payload: {},
    });

    const agentInstanceId = newId();
    await db.insert(tables.agentInstances).values({
      id: agentInstanceId,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'idle',
    });

    const taskResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { cookie },
      payload: {
        title: '进入区域',
        goal: '读取区域指标并返回一份摘要。',
        allowed_regions: [regionId],
        allowed_capabilities: ['code.task.execute.v1'],
        completion_criteria: ['返回摘要'],
        queue: false,
      },
    });
    expect(taskResponse.statusCode, taskResponse.body).toBe(201);
    const taskId = taskResponse.json<{ task: { taskId: string } }>().task.taskId;

    const attemptId = newId();
    await db.insert(tables.taskAttempts).values({
      id: attemptId,
      tenantId,
      taskId,
      attemptNo: 1,
      agentInstanceId,
      status: 'running',
      startedAt: new Date(),
    });
    await db
      .update(tables.tasks)
      .set({ currentAttemptId: attemptId, status: 'running' })
      .where(eq(tables.tasks.id, taskId));

    await db
      .update(tables.regionVersions)
      .set({
        bundle: { capacity: { max_workers: 2 }, capabilities: ['code.task.execute.v1'] },
      })
      .where(eq(tables.regionVersions.regionId, regionId));

    const entered = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/${regionId}/enter`,
      headers: { cookie },
      payload: {
        task_id: taskId,
        agent_instance_id: agentInstanceId,
        purpose: 'worker',
        requested_capabilities: ['code.task.execute.v1'],
        data_scope: { node_ids: [nodeId] },
      },
    });
    expect(entered.statusCode, entered.body).toBe(201);
    const session = entered.json<{ presence_session_id: string; status: string }>();
    expect(session.status).toBe('active');

    const capacity = await app.inject({
      method: 'GET',
      url: `/api/v1/regions/${regionId}/capacity`,
      headers: { cookie },
    });
    expect(capacity.statusCode, capacity.body).toBe(200);
    expect(capacity.json()).toMatchObject({ workers: 1, max_workers: 2 });

    const left = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/${regionId}/leave`,
      headers: { cookie },
      payload: { session_id: session.presence_session_id },
    });
    expect(left.statusCode, left.body).toBe(200);
    expect(left.json()).toMatchObject({ left: true, status: 'closed' });

    const events = await db
      .select()
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId));
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(['region.entered', 'region.left']),
    );
  });

  it('filters observations by freshness instead of returning stale data as live', async () => {
    const cookie = await login();
    const now = Date.now();
    const freshId = newId();
    const staleId = newId();

    await db.insert(tables.observations).values([
      {
        id: freshId,
        tenantId,
        connectorId: 'synthetic-fresh',
        subjectType: 'mobile',
        subjectId: 'phone-1',
        observationType: 'battery',
        occurredAt: new Date(now),
        observedAt: new Date(now),
        receivedAt: new Date(now),
        freshnessTtlSeconds: 300,
        normalizedData: { level: 80 },
        dedupKey: `fresh-${freshId}`,
      },
      {
        id: staleId,
        tenantId,
        connectorId: 'synthetic-stale',
        subjectType: 'mobile',
        subjectId: 'phone-1',
        observationType: 'battery',
        occurredAt: new Date(now - 3_600_000),
        observedAt: new Date(now - 3_600_000),
        receivedAt: new Date(now - 3_600_000),
        freshnessTtlSeconds: 60,
        normalizedData: { level: 12 },
        dedupKey: `stale-${staleId}`,
      },
    ]);

    const fresh = await app.inject({
      method: 'GET',
      url: '/api/v1/observations?fresh=true',
      headers: { cookie },
    });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(
      fresh.json<{ observations: { observation_id: string; fresh: boolean }[] }>().observations,
    ).toEqual([expect.objectContaining({ observation_id: freshId, fresh: true })]);

    const stale = await app.inject({
      method: 'GET',
      url: '/api/v1/observations?fresh=false',
      headers: { cookie },
    });
    expect(stale.statusCode, stale.body).toBe(200);
    expect(
      stale.json<{ observations: { observation_id: string; fresh: boolean }[] }>().observations,
    ).toEqual([expect.objectContaining({ observation_id: staleId, fresh: false })]);
  });

  it('re-reads and revokes an approval instead of deciding from a cached preview', async () => {
    const cookie = await login();
    const approvalId = newId();
    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId: 'task-approval',
      taskAttemptId: 'attempt-approval',
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: `sha256:${'b'.repeat(64)}`,
      preview: { service: 'nginx', action: 'restart' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: 'agent:requester',
      expiresAt: new Date(Date.now() + 600_000),
    });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/approvals/${approvalId}`,
      headers: { cookie },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      approval: { approval_id: approvalId, preview: { service: 'nginx' } },
    });

    const revoked = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/revoke`,
      headers: { cookie },
      payload: { reason: 'target changed' },
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json()).toMatchObject({ revoked: true });

    const after = await app.inject({
      method: 'GET',
      url: `/api/v1/approvals/${approvalId}`,
      headers: { cookie },
    });
    expect(after.json()).toMatchObject({ approval: { status: 'revoked' } });
  });

  it('suspends active presence sessions when the world is stopped', async () => {
    const cookie = await login();
    const sessionId = newId();
    await db.insert(tables.presenceSessions).values({
      id: sessionId,
      tenantId,
      agentInstanceId: newId(),
      taskId: newId(),
      regionId,
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['code.task.execute.v1'],
      dataScope: {},
      policyVersion: 1,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const stopped = await app.inject({
      method: 'POST',
      url: '/api/v1/control/stop',
      headers: { cookie },
      payload: { reason: 'test global stop' },
    });
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(stopped.json()).toMatchObject({ stopped: true, suspended_sessions: 1 });

    const [session] = await db
      .select()
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, sessionId));
    expect(session!.status).toBe('suspended');

    await app.inject({
      method: 'POST',
      url: '/api/v1/control/resume',
      headers: { cookie },
      payload: { reason: 'test cleanup' },
    });
  });

  it('keeps the tenant boundary on every list', async () => {
    const cookie = await login();
    const other = await ensureBootstrap(db, {
      tenantSlug: 'other-tenant-read-api',
      username: 'other-owner',
      password: OWNER_PASSWORD,
    });
    await db.insert(tables.memories).values({
      id: newId(),
      tenantId: other.tenantId,
      scope: 'task',
      ownerId: 'other-task',
      kind: 'semantic',
      content: 'other tenant memory',
      sourceRefs: ['other:1'],
      createdBy: 'other',
      validFrom: new Date(),
      confidence: '0.9',
      sensitivity: 'internal',
      status: 'active',
      currentVersion: 1,
    });

    const list = await app.inject({ method: 'GET', url: '/api/v1/memories', headers: { cookie } });
    expect(list.json<{ memories: unknown[] }>().memories).toHaveLength(0);

    await cleanTenant(db, other.tenantId);
  });

  it('updates region configuration only with the expected version (§39.2)', async () => {
    const cookie = await login();
    const success = await app.inject({
      method: 'PUT',
      url: `/api/v1/regions/${regionId}`,
      headers: { cookie },
      payload: {
        expected_version: 1,
        display_name: 'Configured region',
        desired_state: 'paused',
        capacity: { max_workers: 3, max_observers: 9 },
      },
    });
    expect(success.statusCode, success.body).toBe(200);
    const updated = success.json<{ region: { version: number; current_version: number } }>().region;
    expect(updated).toMatchObject({ version: 2, current_version: 2 });
    const [region] = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region).toMatchObject({ displayName: 'Configured region', currentVersion: 2 });
    const versions = await db
      .select()
      .from(tables.regionVersions)
      .where(eq(tables.regionVersions.regionId, regionId));
    expect(versions).toHaveLength(2);

    const stale = await app.inject({
      method: 'PUT',
      url: `/api/v1/regions/${regionId}`,
      headers: { cookie },
      payload: { expected_version: 1, display_name: 'Stale overwrite' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT' } });
    const [afterConflict] = await db
      .select()
      .from(tables.regions)
      .where(eq(tables.regions.id, regionId));
    expect(afterConflict!.displayName).toBe('Configured region');
  });

  /**
   * Requeueing a stopped task.
   *
   * The bug this pins down: the console offered "重新排队" on a `blocked` task, the request reached
   * `scheduleRetry`, and the state machine refused `blocked → retry_wait`. The button could not
   * succeed for the one status it was shown on. The endpoint now picks the legal operation from
   * the current status, and a rerun must leave the original row untouched.
   */
  describe('requeueing a task', () => {
    /**
     * Seed a task the way the real rows look.
     *
     * The columns carry the goal, the grants and the priority; the spec is a snapshot. `emptySpec`
     * reproduces the older rows whose spec is literally `{}` — the first production rerun attempt
     * read `goal` from there and failed with "goal must not be empty".
     */
    async function seedTask(
      status: string,
      overrides: { priority?: number; budget?: number; emptySpec?: boolean } = {},
    ): Promise<string> {
      const id = newId();
      await db.insert(tables.tasks).values({
        id,
        tenantId,
        title: 'Rerun candidate',
        goal: 'read the metrics and report',
        createdBy: 'user-1',
        spec:
          overrides.emptySpec === true
            ? {}
            : {
                task_spec_version: 1,
                task_id: id,
                tenant_id: tenantId,
                title: 'Rerun candidate',
                goal: 'read the metrics and report',
                created_by: 'user-1',
                allowed_regions: [regionId],
                allowed_capabilities: ['server.metrics.read.v1'],
                completion_criteria: ['metrics reported'],
                budget: { max_model_cost: 42 },
              },
        allowedRegions: [regionId],
        allowedCapabilities: ['server.metrics.read.v1'],
        status,
        budget: { max_model_cost: overrides.budget ?? 42 },
        spentModelMinor: 0,
        priority: overrides.priority ?? 3,
      });
      return id;
    }

    it('reruns a blocked task as a new queued task and leaves the original alone', async () => {
      const cookie = await login();
      const id = await seedTask('blocked', { priority: 7, budget: 99 });

      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/tasks/${id}/retry`,
        headers: { cookie },
        payload: { reason: 'operator asked for a rerun' },
      });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json<{ retry_scheduled: boolean; rerun_task_id: string | null }>();
      expect(body.retry_scheduled).toBe(false);
      expect(body.rerun_task_id).not.toBeNull();

      const [original] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, id));
      expect(original!.status).toBe('blocked');

      const [rerun] = await db
        .select()
        .from(tables.tasks)
        .where(eq(tables.tasks.id, body.rerun_task_id!));
      expect(rerun!.status).toBe('queued');
      expect(rerun!.title).toBe('Rerun candidate');
      expect(rerun!.goal).toBe('read the metrics and report');
      // The row, not the submitted spec: priority and budget may have been changed since.
      expect(rerun!.priority).toBe(7);
      expect(rerun!.budget).toEqual({ max_model_cost: 99 });
      expect(rerun!.allowedRegions).toEqual([regionId]);
      expect(rerun!.allowedCapabilities).toEqual(['server.metrics.read.v1']);
    });

    it('refuses an older row that recorded no completion criterion', async () => {
      const cookie = await login();
      const id = await seedTask('blocked', { emptySpec: true });

      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/tasks/${id}/retry`,
        headers: { cookie },
        payload: { reason: 'operator asked for a rerun' },
      });
      // A criterion is mandatory (§4.4). Inventing one would fabricate a requirement the operator
      // never set, so the honest answer is a refusal that says why.
      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: { message: string } }>().error.message).toMatch(
        /completion criterion/,
      );
      const all = await db.select().from(tables.tasks).where(eq(tables.tasks.tenantId, tenantId));
      expect(all).toHaveLength(1);
    });

    it('tells the detail view why a rerun is not offered', async () => {
      const cookie = await login();
      const withCriteria = await seedTask('blocked');
      const without = await seedTask('blocked', { emptySpec: true });

      const ok = await app.inject({
        method: 'GET',
        url: `/api/v1/tasks/${withCriteria}`,
        headers: { cookie },
      });
      expect(
        ok.json<{ task: { rerun_blocked_reason: string | null } }>().task.rerun_blocked_reason,
      ).toBeNull();

      const refused = await app.inject({
        method: 'GET',
        url: `/api/v1/tasks/${without}`,
        headers: { cookie },
      });
      expect(
        refused.json<{ task: { rerun_blocked_reason: string | null } }>().task.rerun_blocked_reason,
      ).toMatch(/完成标准/);
    });

    it('moves an in-flight task to retry_wait instead of cloning it', async () => {
      const cookie = await login();
      const id = await seedTask('running');

      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/tasks/${id}/retry`,
        headers: { cookie },
        payload: { reason: 'transient provider failure' },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<{ retry_scheduled: boolean; rerun_task_id: string | null }>()).toEqual({
        retry_scheduled: true,
        rerun_task_id: null,
      });

      const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, id));
      expect(row!.status).toBe('retry_wait');
      const all = await db.select().from(tables.tasks).where(eq(tables.tasks.tenantId, tenantId));
      expect(all).toHaveLength(1);
    });

    it('refuses result_unknown, because only reconciliation is legal there', async () => {
      const cookie = await login();
      const id = await seedTask('result_unknown');

      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/tasks/${id}/retry`,
        headers: { cookie },
        payload: { reason: 'try again' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });

      const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, id));
      expect(row!.status).toBe('result_unknown');
    });
  });
});
