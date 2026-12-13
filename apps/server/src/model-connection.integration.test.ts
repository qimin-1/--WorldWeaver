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
import { and, desc, eq } from 'drizzle-orm';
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

  /**
   * A price the operator states is what makes a cost real (§9.4, §9.6).
   *
   * Without one the gateway reports `null`, the ledger marks the row unknown and a task budget
   * cannot gate anything — the deployment's first 105 calls all cost zero for that reason. So the
   * price has to survive the whole path: accepted by the route, stored on the provider, returned
   * to the console, and used by the runtime that resolves the route on a later call.
   */
  it('stores a stated price on the provider and bills the next call with it', async () => {
    const connected = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'priced-provider',
        display_name: 'Priced provider',
        base_url: providerBaseUrl,
        model: 'mock-model',
        api_key: apiKey,
        max_sensitivity: 'internal',
        price_per_1k_input: 200,
        price_per_1k_output: 800,
      },
    });
    expect(connected.statusCode, connected.body).toBe(201);
    expect(connected.json().provider).toMatchObject({
      slug: 'priced-provider',
      price_per_1k_input: 200,
      price_per_1k_output: 800,
    });

    const [stored] = await db
      .select()
      .from(tables.modelProviders)
      .where(
        and(
          eq(tables.modelProviders.tenantId, tenantId),
          eq(tables.modelProviders.slug, 'priced-provider'),
        ),
      );
    expect(stored?.capabilities).toMatchObject({
      pricePer1kInput: 200,
      pricePer1kOutput: 800,
    });

    // The probe reads the same stored prices, so a health check and a chat price identically.
    const probe = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers/priced-provider/test',
      headers: { cookie },
    });
    expect(probe.statusCode, probe.body).toBe(200);
    expect(probe.json().provider).toMatchObject({
      price_per_1k_input: 200,
      price_per_1k_output: 800,
    });

    const sent = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/messages`,
      headers: { cookie },
      payload: { message: 'status?', kind: 'query' },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    const [latest] = await db
      .select()
      .from(tables.usageLedger)
      .where(eq(tables.usageLedger.tenantId, tenantId))
      .orderBy(desc(tables.usageLedger.createdAt))
      .limit(1);
    // 3 input tokens at 200/1000 + 4 output tokens at 800/1000 = 0.6 + 3.2 = 3.8 minor units,
    // stored as an integer column and therefore rounded up to 4. Money is never fractional
    // (§40.1); a sub-unit charge has to land somewhere, and rounding up is what keeps a budget
    // from being slowly exceeded by rounding down.
    expect(latest?.inputTokens).toBe(3);
    expect(latest?.outputTokens).toBe(4);
    expect(Number(latest?.costMinor)).toBe(4);
  });

  it('refuses a half-stated price and a price that is not a number of minor units', async () => {
    const half = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'half-priced',
        display_name: 'Half priced',
        base_url: providerBaseUrl,
        model: 'mock-model',
        api_key: apiKey,
        max_sensitivity: 'internal',
        price_per_1k_input: 200,
      },
    });
    expect(half.statusCode).toBe(400);
    expect(half.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect(half.body).toContain('must be given together');

    const negative = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'negative-priced',
        display_name: 'Negative priced',
        base_url: providerBaseUrl,
        model: 'mock-model',
        api_key: apiKey,
        max_sensitivity: 'internal',
        price_per_1k_input: -1,
        price_per_1k_output: 800,
      },
    });
    expect(negative.statusCode).toBe(400);
    expect(negative.body).toContain('pricePer1kInput');

    // Neither was created, so neither can be routed to later.
    const rows = await db
      .select({ slug: tables.modelProviders.slug })
      .from(tables.modelProviders)
      .where(eq(tables.modelProviders.tenantId, tenantId));
    expect(rows.map((row) => row.slug)).not.toContain('half-priced');
    expect(rows.map((row) => row.slug)).not.toContain('negative-priced');
  });

  it('leaves a provider without a stated price honestly unknown', async () => {
    const connected = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'unpriced-provider',
        display_name: 'Unpriced provider',
        base_url: providerBaseUrl,
        model: 'mock-model',
        api_key: apiKey,
        max_sensitivity: 'internal',
      },
    });
    expect(connected.statusCode, connected.body).toBe(201);
    expect(connected.json().provider).toMatchObject({
      price_per_1k_input: null,
      price_per_1k_output: null,
    });
  });

  it('keeps the legacy profile alias and refuses to call a disabled provider', async () => {
    const profiles = await db
      .select()
      .from(tables.modelProfiles)
      .where(eq(tables.modelProfiles.tenantId, tenantId));
    expect(profiles.map((profile) => profile.slug)).toEqual(
      expect.arrayContaining(['default', 'dev-profile']),
    );

    // Every provider this file connected, disabled, so the next message has nowhere to go. The
    // profile points at whichever provider was connected last, and disabling only one of them
    // would leave a working route behind — which is exactly the bug an earlier version of this
    // test hid by depending on test order.
    const all = await db
      .select({ slug: tables.modelProviders.slug })
      .from(tables.modelProviders)
      .where(eq(tables.modelProviders.tenantId, tenantId));
    expect(all.length).toBeGreaterThan(0);
    for (const provider of all) {
      const disabled = await app.inject({
        method: 'POST',
        url: `/api/v1/models/providers/${provider.slug}/disable`,
        headers: { cookie },
      });
      expect(disabled.statusCode, disabled.body).toBe(200);
    }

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

  /**
   * Several models behind one provider.
   *
   * A relay fronts more than one model but a connection used to record only the single model the
   * operator typed: the rest were invisible to the console and refused by the router as unknown.
   * The provider now stores the whole list, and a profile can be routed to any of them.
   */
  it('records every model the provider serves and routes a profile to any of them', async () => {
    const connected = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'multi-model-provider',
        display_name: 'Multi model provider',
        base_url: providerBaseUrl,
        model: 'mock-model',
        models: ['mock-model', 'mock-large', 'mock-fast', 'mock-model'],
        api_key: apiKey,
        max_sensitivity: 'internal',
        max_context_tokens: 1_000_000,
        max_output_tokens: 110_000,
      },
    });
    expect(connected.statusCode, connected.body).toBe(201);
    expect(connected.json()).toMatchObject({
      provider: {
        // Duplicates collapse, order is preserved, the routed model is present.
        models: ['mock-model', 'mock-large', 'mock-fast'],
        max_context_tokens: 1_000_000,
        max_output_tokens: 110_000,
      },
    });

    const switched = await app.inject({
      method: 'POST',
      url: '/api/v1/models/profiles/default/model',
      headers: { cookie },
      payload: { provider_slug: 'multi-model-provider', model: 'mock-large' },
    });
    expect(switched.statusCode, switched.body).toBe(200);
    expect(switched.json()).toMatchObject({
      profile: { primary: { provider_slug: 'multi-model-provider', model: 'mock-large' } },
    });

    // A model the provider does not serve is refused here, not at the first call.
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/models/profiles/default/model',
      headers: { cookie },
      payload: { provider_slug: 'multi-model-provider', model: 'not-a-model' },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json<{ error: { message: string } }>().error.message).toMatch(
      /not one of the models/,
    );

    const [stored] = await db
      .select()
      .from(tables.modelProviders)
      .where(
        and(
          eq(tables.modelProviders.tenantId, tenantId),
          eq(tables.modelProviders.slug, 'multi-model-provider'),
        ),
      );
    const capabilities = stored!.capabilities as Record<string, unknown>;
    expect(capabilities['maxContextTokens']).toBe(1_000_000);
    expect(capabilities['models']).toEqual(['mock-model', 'mock-large', 'mock-fast']);

    // Clean up so the later "every provider disabled" test has one less route to walk.
    await db
      .delete(tables.modelProviders)
      .where(
        and(
          eq(tables.modelProviders.tenantId, tenantId),
          eq(tables.modelProviders.slug, 'multi-model-provider'),
        ),
      );
  });

  it('refuses an output cap that is not smaller than the window', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/models/providers',
      headers: { cookie },
      payload: {
        slug: 'impossible-window',
        display_name: 'Impossible window',
        base_url: providerBaseUrl,
        model: 'mock-model',
        api_key: apiKey,
        max_context_tokens: 8_000,
        max_output_tokens: 8_000,
      },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json<{ error: { message: string } }>().error.message).toMatch(
      /maxOutputTokens must be smaller than maxContextTokens/,
    );
  });
});
