/**
 * End-to-end model API connection (§9, §23.1).
 *
 * A local OpenAI-compatible server stands in for the operator's provider. The test proves the
 * console route is not cosmetic: the key enters the vault, the provider row stores only a
 * reference, the health probe reaches `/models`, and the next agent chat is served by the new
 * provider without a restart.
 */

import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { loadConfig } from '@world-harness/kernel';
import { newId } from '@world-harness/protocol';

import { buildServer, ensureBootstrap } from './main.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;
const PASSWORD = ['test', 'only', 'connection', 'owner', 'passphrase'].join('-');

describe.skipIf(!hasTestDatabase)('model API connection (§9, §23.1)', () => {
  let pool: Pool;
  let db: Db;
  let app: FastifyInstance;
  let providerServer: Server;
  let providerBaseUrl: string;
  let vaultDir: string;
  let tenantId: string;
  let tenantSlug: string;
  let agentId: string;
  let cookie: string;
  const apiKey = ['test', 'only', 'provider', 'key'].join('-');

  beforeAll(async () => {
    providerServer = createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        let body = '';
        request.on('data', (chunk) => {
          body += String(chunk);
        });
        request.on('end', () => {
          const parsed = JSON.parse(body) as { model?: string };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              id: 'mock-completion',
              model: parsed.model ?? 'mock-model',
              choices: [
                { message: { content: 'reply from connected provider' }, finish_reason: 'stop' },
              ],
              usage: { prompt_tokens: 3, completion_tokens: 4 },
            }),
          );
        });
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
    providerBaseUrl = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}/v1`;

    vaultDir = await mkdtemp(join(tmpdir(), 'wh-model-vault-'));
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantSlug = `model-connection-${newId().slice(-8)}`;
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
      slug: 'connected-agent',
      displayName: 'Connected agent',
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

    const config = loadConfig({
      NODE_ENV: 'development',
      WH_DB_HOST: '127.0.0.1',
      WH_DB_NAME: 'world_harness_test',
      WH_DB_USER: 'wh_owner',
      WH_DB_PASSWORD: PASSWORD,
      WH_SESSION_SECRET: ['session', 'secret', 'value', 'x'.repeat(20)].join('-'),
      WH_VAULT_DIR: vaultDir,
      WH_VAULT_KEY: randomBytes(32).toString('base64'),
    });
    app = await buildServer({ config, pool, db });
    await app.ready();

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'owner', password: PASSWORD, tenant: tenantSlug },
    });
    const session = login.cookies.find((item) => item.name === 'wh_session')!;
    cookie = `${session.name}=${session.value}`;
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
    await cleanTenant(db, tenantId);
    await pool.end();
    await rm(vaultDir, { recursive: true, force: true });
  });

  it('stores the key in the vault, probes health and serves a chat without restart', async () => {
    const connected = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'mock-provider',
        display_name: 'Mock provider',
        base_url: providerBaseUrl,
        model: 'mock-model',
        api_key: apiKey,
        max_sensitivity: 'internal',
      },
    });
    expect(connected.statusCode, connected.body).toBe(201);
    expect(connected.json()).toMatchObject({
      provider: { slug: 'mock-provider', display_name: 'Mock provider', enabled: true },
      profile: { primary: { provider_slug: 'mock-provider', model: 'mock-model' } },
      secret: { scopes: ['model:call'] },
    });
    expect(connected.body).not.toContain(apiKey);

    const [provider] = await db
      .select()
      .from(tables.modelProviders)
      .where(
        and(
          eq(tables.modelProviders.tenantId, tenantId),
          eq(tables.modelProviders.slug, 'mock-provider'),
        ),
      );
    expect(provider?.credentialRef).toMatch(/^secret:[0-9a-f-]{36}$/);
    expect(provider?.credentialRef).not.toContain(apiKey);

    const files = await readdir(vaultDir);
    const materialFiles = await Promise.all(
      files
        .filter((file) => file.endsWith('.secret'))
        .map((file) => readFile(join(vaultDir, file), 'utf8')),
    );
    expect(materialFiles.some((content) => content.includes(apiKey))).toBe(false);

    const probe = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers/mock-provider/test',
      headers: { cookie },
    });
    expect(probe.statusCode, probe.body).toBe(200);
    expect(probe.json()).toMatchObject({ health: { state: 'healthy' } });

    const sent = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/messages`,
      headers: { cookie },
      payload: { message: 'status?', kind: 'query' },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json()).toMatchObject({
      reply: { content: 'reply from connected provider', provider_slug: 'mock-provider' },
    });
    const usage = await db
      .select()
      .from(tables.usageLedger)
      .where(eq(tables.usageLedger.tenantId, tenantId));
    expect(usage).toHaveLength(1);
  });

  it('keeps the legacy profile alias and refuses to call a disabled provider', async () => {
    const profiles = await db
      .select()
      .from(tables.modelProfiles)
      .where(eq(tables.modelProfiles.tenantId, tenantId));
    expect(profiles.map((profile) => profile.slug)).toEqual(
      expect.arrayContaining(['default', 'dev-profile']),
    );

    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers/mock-provider/disable',
      headers: { cookie },
    });
    expect(disabled.statusCode, disabled.body).toBe(200);

    const sent = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/messages`,
      headers: { cookie },
      payload: { message: 'status?', kind: 'query' },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json()).toMatchObject({ model_error: { code: 'PROVIDER_UNHEALTHY' } });
    expect(sent.json()).not.toHaveProperty('reply');
  });
});
