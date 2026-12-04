import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';

import { FakeProvider, ModelGateway } from '@world-harness/models';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { loadConfig, type ModelProviderConfig } from '@world-harness/kernel';
import { newId } from '@world-harness/protocol';

import { buildServer, ensureBootstrap } from './main.js';
import { ConfiguredModelRuntime } from './model-runtime.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;
const PASSWORD = ['test', 'only', 'model', 'owner', 'passphrase'].join('-');

describe.skipIf(!hasTestDatabase)('configured model runtime (§9, §8.5)', () => {
  let pool: Pool;
  let db: Db;
  let app: FastifyInstance;
  let tenantId: string;
  let tenantSlug: string;
  let agentId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantSlug = `model-runtime-${newId().slice(-8)}`;
    const boot = await ensureBootstrap(db, {
      tenantSlug,
      username: 'owner',
      password: PASSWORD,
    });
    tenantId = boot.tenantId;
    const definitionId = newId();
    agentId = newId();
    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: 'model-agent',
      displayName: 'Model agent',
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
    await db.insert(tables.agentInstances).values({
      id: agentId,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'idle',
    });

    const providerConfig: ModelProviderConfig = {
      slug: 'configured-provider',
      baseUrl: 'https://models.example.invalid/v1',
      apiKey: ['test', 'only', 'runtime', 'credential'].join('-'),
      model: 'fake-small',
      maxSensitivity: 'sensitive',
      external: true,
      costRank: 1,
    };
    const provider = new FakeProvider({ slug: providerConfig.slug });
    provider.script({ kind: 'text', content: 'real runtime path' });
    const gateway = new ModelGateway({
      routes: [
        {
          provider,
          providerSlug: provider.slug,
          model: providerConfig.model,
          maxSensitivity: 'sensitive',
          external: true,
          costRank: 1,
          enabled: true,
        },
      ],
      allowExternalSensitiveData: true,
    });
    const runtime = new ConfiguredModelRuntime(db, providerConfig, true, gateway);
    await runtime.ensureCatalogue(tenantId);
    const config = loadConfig({
      NODE_ENV: 'development',
      WH_DB_HOST: '127.0.0.1',
      WH_DB_NAME: 'world_harness_test',
      WH_DB_USER: 'wh_owner',
      WH_DB_PASSWORD: PASSWORD,
      WH_SESSION_SECRET: ['session', 'secret', 'value', 'x'.repeat(20)].join('-'),
    });
    app = await buildServer({ config, pool, db, modelRuntime: runtime });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  it('answers through the gateway and persists reply plus usage evidence', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'owner', password: PASSWORD, tenant: tenantSlug },
    });
    const session = login.cookies.find((cookie) => cookie.name === 'wh_session')!;
    const cookie = `${session.name}=${session.value}`;
    const sent = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/messages`,
      headers: { cookie },
      payload: { message: 'status?', kind: 'query' },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json()).toMatchObject({
      reply: { content: 'real runtime path', provider_slug: 'configured-provider' },
    });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}`,
      headers: { cookie },
    });
    expect(detail.body).toContain('real runtime path');
    const usage = await db.select().from(tables.usageLedger);
    expect(usage.filter((row) => row.tenantId === tenantId)).toHaveLength(1);
    const catalogue = await db.select().from(tables.modelProviders);
    expect(catalogue.filter((row) => row.tenantId === tenantId)).toHaveLength(1);
  });
});
