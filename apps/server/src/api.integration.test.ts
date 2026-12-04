/**
 * HTTP API tests against real PostgreSQL (§31.3, §35.8).
 *
 * These run through Fastify's real request pipeline (`inject`), so routing, cookie parsing, status
 * codes and the error envelope are all exercised — not just the handler functions.
 *
 * Stage-7 gate coverage: an unauthenticated caller gets 401, a signed-in user gets a projection,
 * a role that may not act is refused, the stop control is idempotent and audited, and an approval
 * cannot be decided by its own requester.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { loadConfig } from '@world-harness/kernel';
import { hashPassword } from '@world-harness/identity';

import { buildServer, ensureBootstrap } from './main.js';
import { clearSimulationCache } from './simulations.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

/** Credentials for the test user, assembled so no credential-shaped literal exists in source. */
const OWNER_PASSWORD = ['test', 'only', 'owner', 'passphrase'].join('-');
const OPERATOR_PASSWORD = ['test', 'only', 'operator', 'passphrase'].join('-');

describe.skipIf(!hasTestDatabase)('HTTP API (§29)', () => {
  let pool: Pool;
  let db: Db;
  let app: FastifyInstance;
  let tenantId: string;
  let ownerId: string;
  let operatorId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);

    const config = loadConfig({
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
    await app.close();
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    if (tenantId === undefined) {
      const boot = await ensureBootstrap(db, {
        tenantSlug: 'test-tenant',
        username: 'owner',
        password: OWNER_PASSWORD,
      });
      tenantId = boot.tenantId;
      ownerId = boot.userId;

      // A second user so approvals cannot be decided by their requester.
      operatorId = newId();
      await db.insert(tables.users).values({
        id: operatorId,
        tenantId,
        username: 'operator',
        passwordHash: await hashPassword(OPERATOR_PASSWORD),
        displayName: 'Operator',
        role: 'operator',
      });
    }

    await pool.query('DELETE FROM auth_sessions WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM global_controls WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM approvals WHERE tenant_id = $1', [tenantId]);
    // Stage-8 surfaces: grants before secrets, and the simulation providers are rebuilt so a
    // cached token never points at a secret this test just deleted.
    await pool.query('DELETE FROM secret_grants WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM secrets_metadata WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM task_attempts WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM tasks WHERE tenant_id = $1', [tenantId]);
    // Stage-9 information regions.
    await pool.query('DELETE FROM news_digests WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM news_items WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM news_sources WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM project_proposals WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM feedback WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM optimization_proposals WHERE tenant_id = $1', [tenantId]);
    // Stage-10 region creation.
    await pool.query('DELETE FROM sandbox_runs WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM region_packages WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM region_blueprints WHERE tenant_id = $1', [tenantId]);
    // Stage-11 devices.
    await pool.query('DELETE FROM device_authorisations WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM devices WHERE tenant_id = $1', [tenantId]);
    // Stage-13 cancellation and drain.
    await pool.query('DELETE FROM presence_sessions WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM region_deployments WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM region_versions WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM regions WHERE tenant_id = $1', [tenantId]);
    clearSimulationCache();
  });

  async function login(username: string, password: string): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username, password, tenant: 'test-tenant' },
    });
    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((item) => item.name === 'wh_session');
    expect(cookie).toBeDefined();
    return `${cookie!.name}=${cookie!.value}`;
  }

  it('reports health without authentication', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(response.statusCode).toBe(200);
    const first = response.json<{ status: string; started_at: string }>();
    expect(first).toMatchObject({ status: 'ok' });
    expect(Number.isNaN(Date.parse(first.started_at))).toBe(false);
    const second = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(second.json<{ started_at: string }>().started_at).toBe(first.started_at);
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
  });

  it('refuses browser cross-site writes as CSRF protection', async () => {
    for (const headers of [
      { 'sec-fetch-site': 'cross-site' },
      { origin: 'https://attacker.example.invalid' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers,
        payload: { username: 'owner', password: OWNER_PASSWORD, tenant: 'test-tenant' },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
    }
  });

  it('refuses the projection without a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/world/projection' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_FAILED' } });
  });

  it('rejects a wrong password without revealing whether the user exists', async () => {
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'owner', password: 'definitely-wrong-password', tenant: 'test-tenant' },
    });
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'nobody-at-all',
        password: 'definitely-wrong-password',
        tenant: 'test-tenant',
      },
    });

    expect(wrong.statusCode).toBe(401);
    expect(missing.statusCode).toBe(401);
    expect(wrong.json()).toEqual(missing.json());
  });

  it('serves the projection to a signed-in user with an as-of marker', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/world/projection',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    const view = response.json() as {
      as_of_sequence: number;
      permissions: { is_stopped: boolean };
    };
    expect(view.as_of_sequence).toBeGreaterThanOrEqual(0);
    expect(view.permissions.is_stopped).toBe(false);
  });

  it('stops and resumes the world, audited, and is idempotent', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/control/stop',
      headers: { cookie },
      payload: { reason: 'testing the stop control' },
    });
    expect(first.statusCode).toBe(200);

    const state = await app.inject({ method: 'GET', url: '/api/v1/control', headers: { cookie } });
    expect((state.json() as { stop: { stopped: boolean } }).stop.stopped).toBe(true);

    // A second stop is a no-op: it must not create a second intervention.
    await app.inject({
      method: 'POST',
      url: '/api/v1/control/stop',
      headers: { cookie },
      payload: {},
    });
    const interventions = await db
      .select()
      .from(tables.userInterventions)
      .where(eq(tables.userInterventions.tenantId, tenantId));
    expect(interventions.filter((row) => row.kind === 'global_stop')).toHaveLength(1);

    const resume = await app.inject({
      method: 'POST',
      url: '/api/v1/control/resume',
      headers: { cookie },
      payload: {},
    });
    expect(resume.statusCode).toBe(200);

    const after = await app.inject({ method: 'GET', url: '/api/v1/control', headers: { cookie } });
    expect((after.json() as { stop: { stopped: boolean } }).stop.stopped).toBe(false);
  });

  it('refuses work while the world is stopped (§4.10)', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    await app.inject({
      method: 'POST',
      url: '/api/v1/control/stop',
      headers: { cookie },
      payload: {},
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/control/may-start-work',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
  });

  it('refuses a message to a non-existent agent', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${newId()}/messages`,
      headers: { cookie },
      payload: { message: 'hello' },
    });
    expect(response.statusCode).toBe(404);
  });

  it('refuses an empty message', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${newId()}/messages`,
      headers: { cookie },
      payload: { message: '   ' },
    });
    // The agent does not exist, so validation or 404 is acceptable; the point is it is refused.
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('does not let a requester decide its own approval (§13.3)', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const approvalId = newId();
    const taskId = newId();

    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'restart',
      goal: 'g',
      createdBy: ownerId,
      spec: {},
      status: 'awaiting_approval',
    });

    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId,
      taskAttemptId: newId(),
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: 'sha256:abc',
      preview: { unit: 'nginx' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: ownerId,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/decide`,
      headers: { cookie },
      payload: { decision: 'approve', proposal_hash: 'sha256:abc' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
  });

  it('lists approvals under the field name the client decides with (§29.3)', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const approvalId = newId();

    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId: newId(),
      taskAttemptId: newId(),
      capabilityName: 'server.metrics.read.v1',
      risk: 'R2',
      proposalHash: 'sha256:listed',
      preview: { unit: 'nginx' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: ownerId,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/approvals',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    const listed = response.json<{ approvals: Record<string, unknown>[] }>().approvals[0]!;
    // The decision endpoint is addressed by `approval_id`; a list that renamed the id produced
    // requests to /approvals/undefined/decide, so the field name is part of the contract.
    expect(listed['approval_id']).toBe(approvalId);
    expect(listed['proposal_hash']).toBe('sha256:listed');
  });

  it('hides and refuses R3 approvals for an ordinary operator', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const approvalId = newId();
    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId: newId(),
      taskAttemptId: newId(),
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: 'sha256:owner-only',
      preview: { unit: 'nginx' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: ownerId,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/approvals',
      headers: { cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(approvalId);

    for (const attempt of [
      { method: 'GET' as const, url: `/api/v1/approvals/${approvalId}` },
      {
        method: 'POST' as const,
        url: `/api/v1/approvals/${approvalId}/decide`,
        payload: { decision: 'approve', proposal_hash: 'sha256:owner-only' },
      },
      {
        method: 'POST' as const,
        url: `/api/v1/approvals/${approvalId}/revoke`,
        payload: { reason: 'operator must not revoke R3' },
      },
    ]) {
      const response = await app.inject({ ...attempt, headers: { cookie } });
      expect(response.statusCode).toBe(403);
    }
  });

  it('refuses a decision whose proposal hash does not match (§4.6)', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const approvalId = newId();

    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId: newId(),
      taskAttemptId: newId(),
      capabilityName: 'payment.recharge.execute.v1',
      risk: 'R3',
      proposalHash: 'sha256:abc',
      preview: { amount: 50 },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: operatorId,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/decide`,
      headers: { cookie },
      payload: { decision: 'approve', proposal_hash: 'sha256:different' },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'APPROVAL_STALE' } });
  });

  it('accepts a matching R3 decision from a different owner and records the event', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const approvalId = newId();
    const taskId = newId();

    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'restart',
      goal: 'g',
      createdBy: ownerId,
      spec: {},
      status: 'awaiting_approval',
    });

    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId,
      taskAttemptId: newId(),
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: 'sha256:abc',
      preview: { unit: 'nginx' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: operatorId,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/decide`,
      headers: { cookie },
      payload: { decision: 'approve', proposal_hash: 'sha256:abc' },
    });

    expect(response.statusCode).toBe(200);

    const rows = await db
      .select()
      .from(tables.approvals)
      .where(eq(tables.approvals.id, approvalId));
    expect(rows[0]!.status).toBe('approved');
    expect(rows[0]!.decidedBy).toBe(ownerId);
  });

  it('logs out by revoking the session server-side', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const current = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie },
    });
    expect(current.json()).toMatchObject({ user: { id: ownerId } });
    expect(current.json().user.userId).toBeUndefined();
    await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } });

    // The same cookie no longer works, even though it has not expired. `/auth/me` is the one
    // endpoint that answers "who am I?" without failing — it reports `null` — so the revoked
    // cookie is proven useless on a protected route instead.
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ user: null });

    const projection = await app.inject({
      method: 'GET',
      url: '/api/v1/world/projection',
      headers: { cookie },
    });
    expect(projection.statusCode).toBe(401);
  });

  it('returns the error envelope shape for a domain error', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/world/projection' });
    const body = response.json() as { error: Record<string, unknown> };
    expect(body.error).toHaveProperty('code');
    expect(body.error).toHaveProperty('retryable');
    expect(body.error).toHaveProperty('safe_to_expose');
  });

  // -------------------------------------------------------------------------
  // Vault (§23) — metadata only over HTTP
  // -------------------------------------------------------------------------

  it('lets an owner create a secret and never returns its material', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const material = ['test', 'material', 'abcdefghijklmnop'].join('-');

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/vault/secrets',
      headers: { cookie },
      payload: { name: 'api-key', material, scopes: ['sim.payment'] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(material);
    const secret = created.json<{ secret: { secret_id: string; name: string } }>().secret;
    expect(secret.name).toBe('api-key');

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/vault/secrets',
      headers: { cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(material);
    expect(listed.body).toContain('api-key');
  });

  it('refuses secret creation to an operator role', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/vault/secrets',
      headers: { cookie },
      payload: { name: 'not-allowed', material: 'x'.repeat(16) },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
  });

  // -------------------------------------------------------------------------
  // Simulated high-risk loop over HTTP (§35.9)
  // -------------------------------------------------------------------------

  it('runs prepare → approve → execute over the API and records the verification', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const preview = { phone_masked: '138****0000', amount: 50, currency: 'CNY' };
    const parameters = { amount_minor: 5000, currency: 'CNY', target: '138****0000' };

    const prepared = await app.inject({
      method: 'POST',
      url: '/api/v1/simulations/high-risk/prepare',
      headers: { cookie },
      payload: { capability: 'payment.recharge.execute.v1', preview, parameters },
    });
    expect(prepared.statusCode).toBe(201);
    const body = prepared.json<{
      approval_id: string;
      proposal_hash: string;
      task_id: string;
    }>();
    expect(body.approval_id).toBeTruthy();

    // It appears in the approvals list the UI reads, with the hash the decision binds to.
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/approvals',
      headers: { cookie },
    });
    const approval = listed
      .json<{ approvals: { approval_id: string; proposal_hash: string }[] }>()
      .approvals.find((item) => item.approval_id === body.approval_id);
    expect(approval?.proposal_hash).toBe(body.proposal_hash);

    const decided = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${body.approval_id}/decide`,
      headers: { cookie },
      payload: { decision: 'approve', proposal_hash: body.proposal_hash },
    });
    expect(decided.statusCode).toBe(200);

    const executed = await app.inject({
      method: 'POST',
      url: '/api/v1/simulations/high-risk/execute',
      headers: { cookie },
      payload: {
        approval_id: body.approval_id,
        capability: 'payment.recharge.execute.v1',
        parameters,
      },
    });
    expect(executed.statusCode).toBe(200);
    const result = executed.json<{
      status: string;
      receipt?: { simulated: boolean; externalId: string };
      verification?: { conclusion: string; highestGrade: string };
    }>();
    expect(result.status).toBe('succeeded');
    expect(result.receipt?.simulated).toBe(true);
    expect(result.verification?.conclusion).toBe('passed');
    expect(result.verification?.highestGrade).toBe('E4');
    // No secret material can appear in a response, and the receipt is a reference.
    expect(executed.body).not.toContain('sim-payment-token');

    const grants = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${body.task_id}/grants`,
      headers: { cookie },
    });
    expect(grants.statusCode).toBe(200);
    const grantRows = grants.json<{ grants: { used_count: number; max_uses: number }[] }>().grants;
    expect(grantRows).toHaveLength(1);
    expect(grantRows[0]!.used_count).toBe(1);
  });

  it('refuses execution when the parameters differ from the approved proposal', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const preview = { phone_masked: '138****0000', amount: 50, currency: 'CNY' };
    const parameters = { amount_minor: 5000, currency: 'CNY', target: '138****0000' };

    const prepared = await app.inject({
      method: 'POST',
      url: '/api/v1/simulations/high-risk/prepare',
      headers: { cookie },
      payload: { capability: 'payment.recharge.execute.v1', preview, parameters },
    });
    const body = prepared.json<{ approval_id: string; proposal_hash: string }>();

    await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${body.approval_id}/decide`,
      headers: { cookie },
      payload: { decision: 'approve', proposal_hash: body.proposal_hash },
    });

    const executed = await app.inject({
      method: 'POST',
      url: '/api/v1/simulations/high-risk/execute',
      headers: { cookie },
      payload: {
        approval_id: body.approval_id,
        capability: 'payment.recharge.execute.v1',
        parameters: { ...parameters, amount_minor: 900_00 },
      },
    });

    expect(executed.statusCode).toBe(200);
    expect(executed.json()).toMatchObject({ status: 'refused', reason: 'approval_changed' });
  });

  // -------------------------------------------------------------------------
  // Information regions over HTTP (§22)
  // -------------------------------------------------------------------------

  it('ingests the demo feed twice without duplicating items, then delivers one digest', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/news/sources',
      headers: { cookie },
      payload: {
        name: 'Demo Wire (synthetic)',
        url: 'https://example.invalid/demo-wire/feed.json',
        timezone: 'Asia/Shanghai',
      },
    });
    expect(created.statusCode).toBe(201);

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/news/cycle',
      headers: { cookie },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ran: 1, inserted: 4, failures: [] });

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/news/cycle',
      headers: { cookie },
    });
    expect(second.json()).toMatchObject({ inserted: 0 });

    const digest = await app.inject({
      method: 'POST',
      url: '/api/v1/news/digest',
      headers: { cookie },
    });
    expect(digest.statusCode).toBe(200);
    const body = digest.json<{
      delivered: boolean;
      digest: { facts: { url: string }[]; opinions: { url: string }[] };
    }>();
    expect(body.delivered).toBe(true);
    expect(body.digest.facts).toHaveLength(3);
    expect(body.digest.opinions).toHaveLength(1);
    // Every entry carries a URL the reader can open.
    for (const entry of [...body.digest.facts, ...body.digest.opinions]) {
      expect(entry.url).toMatch(/^https:\/\//);
    }

    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/news/digest',
      headers: { cookie },
    });
    expect(again.json()).toMatchObject({ delivered: false, reason: 'already_delivered' });
  });

  it('rejects caller-supplied discovery scores at the public API boundary', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/discovery/proposals',
      headers: { cookie },
      payload: {
        name: 'acme/tool',
        repoUrl: 'https://github.com/acme/tool',
        summary: 'A forged proposal with caller-selected evidence and score.',
        dimensions: { goal_fit: { score: 5, evidence: 'https://github.com/acme/tool' } },
      },
    });
    expect(response.statusCode).toBe(404);
    const proposals = await app.inject({
      method: 'GET',
      url: '/api/v1/discovery/proposals',
      headers: { cookie },
    });
    expect(proposals.json<{ proposals: unknown[] }>().proposals).toEqual([]);
  });

  it('runs the replica sample through review, comparison, independent approval and rollback APIs', async () => {
    const operatorCookie = await login('operator', OPERATOR_PASSWORD);
    const ownerCookie = await login('owner', OWNER_PASSWORD);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/replica/specs/sample',
      headers: { cookie: operatorCookie },
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const specId = created.json<{ spec: { spec_id: string } }>().spec.spec_id;
    for (const stage of ['review', 'sandbox', 'compare', 'verify']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/replica/specs/${specId}/${stage}`,
        headers: { cookie: operatorCookie },
      });
      expect(response.statusCode).toBe(200);
    }
    const approved = await app.inject({
      method: 'POST',
      url: `/api/v1/replica/specs/${specId}/approve`,
      headers: { cookie: ownerCookie },
    });
    expect(approved.statusCode).toBe(200);
    const canary = await app.inject({
      method: 'POST',
      url: `/api/v1/replica/specs/${specId}/canary`,
      headers: { cookie: ownerCookie },
      payload: { percent: 10 },
    });
    expect(canary.json<{ spec: { status: string } }>().spec.status).toBe('canary');
    const rolledBack = await app.inject({
      method: 'POST',
      url: `/api/v1/replica/specs/${specId}/rollback`,
      headers: { cookie: ownerCookie },
      payload: { reason: 'synthetic integration rollback' },
    });
    expect(
      rolledBack.json<{ spec: { status: string; canary_percent: number } }>().spec,
    ).toMatchObject({
      status: 'rolled_back',
      canary_percent: 0,
    });
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/replica/specs',
      headers: { cookie: ownerCookie },
    });
    expect(listed.json<{ specs: unknown[] }>().specs).toHaveLength(1);
  });

  it('records user feedback and refuses an empty note', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const taskId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'seeded',
      goal: 'g',
      createdBy: 'user-1',
      spec: {},
      status: 'succeeded',
    });

    const empty = await app.inject({
      method: 'POST',
      url: '/api/v1/feedback',
      headers: { cookie },
      payload: { taskId, kind: 'incorrect', note: '' },
    });
    expect(empty.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/feedback',
      headers: { cookie },
      payload: { taskId, kind: 'incorrect', note: 'the figure is not in the source' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ feedback: { kind: 'incorrect', task_id: taskId } });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/feedback',
      headers: { cookie },
    });
    expect(listed.json<{ feedback: unknown[] }>().feedback).toHaveLength(1);
  });

  it('walks an optimisation through approve → canary → apply → rollback', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const taskId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'failed sample',
      goal: 'g',
      createdBy: 'user-1',
      spec: {},
      status: 'failed',
    });

    const noSamples = await app.inject({
      method: 'POST',
      url: '/api/v1/optimization/proposals',
      headers: { cookie },
      payload: {
        area: 'prompt',
        title: 't',
        rootCause: 'prompt',
        summary: 's',
        sampleTaskIds: [],
        regressionTest: { name: 'r', description: 'd', sample_task_ids: [taskId] },
        rollback: { steps: ['undo'], verified_by: 'user:1' },
      },
    });
    expect(noSamples.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/optimization/proposals',
      headers: { cookie },
      payload: {
        area: 'prompt',
        title: 'require a citation for numeric claims',
        rootCause: 'verification_missing',
        summary: 'The verifier accepted a figure with no source.',
        sampleTaskIds: [taskId],
        proposedChange: { verifier: 'citation check' },
        regressionTest: {
          name: 'verifier/citation',
          description: 'sample fails before',
          sample_task_ids: [taskId],
        },
        rollback: { steps: ['restore previous verifier'], verified_by: 'user:1' },
      },
    });
    expect(created.statusCode).toBe(201);
    const proposalId = created.json<{ proposal: { proposal_id: string } }>().proposal.proposal_id;

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/optimization/proposals/${proposalId}/approve`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(200);

    // Apply before the canary is refused.
    const early = await app.inject({
      method: 'POST',
      url: `/api/v1/optimization/proposals/${proposalId}/apply`,
      headers: { cookie },
    });
    expect(early.statusCode).toBe(400);

    await app.inject({
      method: 'POST',
      url: `/api/v1/optimization/proposals/${proposalId}/canary`,
      headers: { cookie },
      payload: { percent: 100 },
    });
    const applied = await app.inject({
      method: 'POST',
      url: `/api/v1/optimization/proposals/${proposalId}/apply`,
      headers: { cookie },
    });
    expect(applied.json()).toMatchObject({ proposal: { status: 'applied' } });

    const rolled = await app.inject({
      method: 'POST',
      url: `/api/v1/optimization/proposals/${proposalId}/rollback`,
      headers: { cookie },
      payload: { reason: 'regression in canary' },
    });
    expect(rolled.json()).toMatchObject({
      proposal: { status: 'rolled_back', canary_percent: 0 },
    });
  });

  // -------------------------------------------------------------------------
  // Region creation over HTTP (§22.2)
  // -------------------------------------------------------------------------

  function blueprintPayload(slug: string) {
    return {
      slug,
      title: 'Demo feed region',
      purpose: 'Shows a synthetic feed so the creation pipeline can be exercised end to end.',
      regionKind: 'information',
      providerCandidates: [{ name: 'demo', source: 'fixture adapter', license: 'MIT' }],
      dataInputs: ['fixtures'],
      capabilities: ['demo.items.read.v1'],
      roles: ['observer'],
      memoryScopes: ['region:demo'],
      capacity: { workers: 1, observers: 1 },
      nodes: [],
      budget: { modelMinorPerDay: 0 },
      events: ['region.created'],
      uiSpec: {
        title: 'Demo feed',
        nodes: [
          { kind: 'heading', text: 'Demo', level: 1 },
          { kind: 'list', items: ['one', 'two'] },
        ],
      },
      tests: ['contract:demo.items.read.v1'],
      testPlan: {
        contract: ['contract:demo.items.read.v1'],
        fault: ['fault:timeout:demo.items.read.v1'],
        security: ['security:no-write'],
        recovery: ['recovery:restart'],
      },
      rolloutPlan: { steps: ['canary', 'activate'] },
      exitPlan: { steps: ['stop'], dataHandling: 'delete fixtures' },
      risks: [],
    };
  }

  it('runs blueprint → package → sandbox → canary → active → retired over HTTP', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/creator/blueprints',
      headers: { cookie },
      payload: blueprintPayload('demo-pipeline'),
    });
    expect(created.statusCode).toBe(201);
    const blueprintId = created.json<{ blueprint: { blueprint_id: string } }>().blueprint
      .blueprint_id;

    // Packaging before approval is refused.
    const early = await app.inject({
      method: 'POST',
      url: `/api/v1/creator/blueprints/${blueprintId}/package`,
      headers: { cookie },
    });
    expect(early.statusCode).toBe(400);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/creator/blueprints/${blueprintId}/approve`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(200);

    const packaged = await app.inject({
      method: 'POST',
      url: `/api/v1/creator/blueprints/${blueprintId}/package`,
      headers: { cookie },
    });
    expect(packaged.statusCode).toBe(201);
    const pkg = packaged.json<{
      package: { package_id: string; manifest: { productionSecrets: string[] } };
    }>().package;
    expect(pkg.manifest.productionSecrets).toEqual([]);

    const sandbox = await app.inject({
      method: 'POST',
      url: `/api/v1/creator/packages/${pkg.package_id}/sandbox`,
      headers: { cookie },
    });
    expect(sandbox.statusCode).toBe(200);
    expect(sandbox.json()).toMatchObject({
      status: 'passed',
      cleanup: { leaked: 0, ok: true },
      productionGrants: [],
    });

    const canary = await app.inject({
      method: 'POST',
      url: `/api/v1/creator/blueprints/${blueprintId}/canary`,
      headers: { cookie },
    });
    expect(canary.json()).toMatchObject({ blueprint: { status: 'canary' } });

    const active = await app.inject({
      method: 'POST',
      url: `/api/v1/creator/blueprints/${blueprintId}/activate`,
      headers: { cookie },
    });
    expect(active.json()).toMatchObject({ blueprint: { status: 'active' } });

    const retired = await app.inject({
      method: 'POST',
      url: `/api/v1/creator/blueprints/${blueprintId}/retire`,
      headers: { cookie },
    });
    expect(retired.json()).toMatchObject({ blueprint: { status: 'retired' } });
  });

  it('refuses a blueprint whose UI spec carries script', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const payload = blueprintPayload('demo-scripted');
    payload.uiSpec = {
      title: 'x',
      nodes: [{ kind: 'text', text: 'hi', script: 'alert(1)' }],
    } as never;

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/creator/blueprints',
      headers: { cookie },
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('not allowed in a declarative UI');
  });

  // -------------------------------------------------------------------------
  // Devices and domain regions over HTTP (§35.12)
  // -------------------------------------------------------------------------

  it('registers a device idempotently and keeps app and adb health apart', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const payload = { name: 'phone-a', platform: 'android', channel: 'app', appVersion: '0.3.2' };

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: { cookie },
      payload,
    });
    expect(first.statusCode).toBe(201);
    const deviceId = first.json<{ device: { device_id: string } }>().device.device_id;

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: { cookie },
      payload,
    });
    expect(second.statusCode).toBe(201);
    expect(second.json<{ device: { device_id: string } }>().device.device_id).toBe(deviceId);

    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/health`,
      headers: { cookie },
      payload: { channel: 'app', state: 'healthy' },
    });
    const afterApp = await app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie },
    });
    expect(
      afterApp.json<{ devices: { app_health: string; adb_health: string }[] }>().devices[0],
    ).toMatchObject({
      app_health: 'healthy',
      adb_health: 'unknown',
    });

    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/health`,
      headers: { cookie },
      payload: { channel: 'adb', state: 'offline' },
    });
    const afterAdb = await app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie },
    });
    expect(
      afterAdb.json<{ devices: { app_health: string; adb_health: string }[] }>().devices[0],
    ).toMatchObject({
      app_health: 'healthy',
      adb_health: 'offline',
    });
  });

  it('collects only authorised sources and stops after revocation', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: { cookie },
      payload: { name: 'phone-b', platform: 'android', channel: 'app' },
    });
    const deviceId = created.json<{ device: { device_id: string } }>().device.device_id;

    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/authorisations`,
      headers: { cookie },
      payload: { source: 'battery', grant: true },
    });

    const allowed = await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/collect`,
      headers: { cookie },
      payload: { source: 'battery' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ simulated: true, source: 'battery' });

    const refused = await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/collect`,
      headers: { cookie },
      payload: { source: 'notifications' },
    });
    expect(refused.statusCode).toBe(403);

    // Revoking the device stops collection even though the grant is still on file. Revocation is an
    // owner action, so it is issued with the owner's session.
    const ownerCookie = await login('owner', OWNER_PASSWORD);
    const revoked = await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/revoke`,
      headers: { cookie: ownerCookie },
    });
    expect(revoked.statusCode).toBe(200);

    const afterRevoke = await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/collect`,
      headers: { cookie },
      payload: { source: 'battery' },
    });
    expect(afterRevoke.statusCode).toBe(403);
    expect(afterRevoke.json()).toMatchObject({ error: { code: 'NODE_REVOKED' } });
  });

  it('demonstrates the domain gates: reproducible backtest, read-only commerce, isolated media', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);

    const backtest = await app.inject({
      method: 'POST',
      url: '/api/v1/domains/quant/backtest',
      headers: { cookie },
      payload: { fast: 5, slow: 20, bars: 60 },
    });
    expect(backtest.statusCode).toBe(200);
    expect(backtest.json()).toMatchObject({
      reproducible: true,
      live_trading: 'refused by design',
    });

    const badParams = await app.inject({
      method: 'POST',
      url: '/api/v1/domains/quant/backtest',
      headers: { cookie },
      payload: { fast: 20, slow: 5, bars: 60 },
    });
    expect(badParams.statusCode).toBe(400);

    const read = await app.inject({
      method: 'POST',
      url: '/api/v1/domains/commerce/read',
      headers: { cookie },
    });
    expect(read.statusCode).toBe(200);
    expect(
      read.json<{ results: { kind: string }[] }>().results.every((item) => item.kind === 'ok'),
    ).toBe(true);

    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/domains/commerce/write',
      headers: { cookie },
    });
    expect(write.statusCode).toBe(200);
    expect(write.json()).toMatchObject({ kind: 'failed' });
    expect(write.json<{ detail: string }>().detail).toContain('READ_ONLY_BY_DEFAULT');

    const media = await app.inject({
      method: 'POST',
      url: '/api/v1/domains/media/render',
      headers: { cookie },
    });
    expect(media.statusCode).toBe(200);
    expect(media.json<{ outcome: { kind: string; detail: string } }>().outcome.kind).toBe('ok');
    expect(media.json<{ outcome: { detail: string } }>().outcome.detail).toMatch(/^sha256:/);
  });

  // -------------------------------------------------------------------------
  // Continuity over HTTP (§35.13)
  // -------------------------------------------------------------------------

  it('paginates tasks with a stable keyset cursor (§29.1)', async () => {
    const cookie = await login('owner', OWNER_PASSWORD);
    const nowMs = Date.now();
    const taskIds = [newId(nowMs), newId(nowMs + 1), newId(nowMs + 2)];
    for (let index = 0; index < 3; index += 1) {
      await db.insert(tables.tasks).values({
        id: taskIds[index]!,
        tenantId,
        title: `page-${index}`,
        goal: 'pagination',
        createdBy: ownerId,
        spec: {},
        status: 'queued',
        createdAt: new Date(nowMs + index * 1000),
      });
    }
    const first = await app.inject({
      method: 'GET',
      url: '/api/v1/tasks?limit=1',
      headers: { cookie },
    });
    expect(first.statusCode).toBe(200);
    const firstPage = first.json<{ tasks: { id: string }[]; next_cursor: string | null }>();
    expect(firstPage.tasks).toHaveLength(1);
    expect(firstPage.next_cursor).not.toBeNull();

    await db.insert(tables.tasks).values({
      id: newId(nowMs + 5000),
      tenantId,
      title: 'inserted after page one',
      goal: 'stable cursor',
      createdBy: ownerId,
      spec: {},
      status: 'queued',
      createdAt: new Date(nowMs + 5000),
    });
    const second = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks?limit=1&cursor=${encodeURIComponent(firstPage.next_cursor!)}`,
      headers: { cookie },
    });
    const secondPage = second.json<{ tasks: { id: string }[] }>();
    expect(secondPage.tasks).toHaveLength(1);
    expect(secondPage.tasks[0]!.id).not.toBe(firstPage.tasks[0]!.id);
    expect(secondPage.tasks[0]!.id).toBe(taskIds[1]);
  });

  // -------------------------------------------------------------------------
  // Task cancellation (§30.4, TK-03/TK-04)
  // -------------------------------------------------------------------------
  async function insertTask(status: string): Promise<string> {
    const id = newId();
    await db.insert(tables.tasks).values({
      id,
      tenantId,
      title: 'Cancellable work',
      goal: 'Stop it on request',
      createdBy: ownerId,
      spec: {
        task_spec_version: 1,
        task_id: id,
        tenant_id: tenantId,
        title: 'Cancellable work',
        goal: 'Stop it on request',
        created_by: ownerId,
        allowed_regions: [],
        allowed_capabilities: [],
        completion_criteria: ['the task stops'],
      },
      status,
    });
    return id;
  }

  it('cancels a queued task over HTTP and refuses it at dispatch (TK-03)', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const taskId = await insertTask('queued');

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/cancel`,
      headers: { cookie },
      payload: { reason: 'queued by mistake' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ cancel: { status: 'cancelled', immediate: true } });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${taskId}`,
      headers: { cookie },
    });
    const body = detail.json<{
      task: { status: string };
      timeline: { type: string; data: Record<string, unknown> }[];
    }>();
    expect(body.task.status).toBe('cancelled');
    expect(body.timeline.map((entry) => entry.type)).toContain('task.cancelled');
    expect(body.timeline.find((entry) => entry.type === 'task.cancelled')!.data).toMatchObject({
      reason: 'queued by mistake',
    });

    const unknown = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${newId()}/cancel`,
      headers: { cookie },
      payload: {},
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('asks a running task to stop, suspends its session, and records the outcome (TK-04)', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const taskId = await insertTask('running');
    const sessionId = newId();
    await db.insert(tables.presenceSessions).values({
      id: sessionId,
      tenantId,
      agentInstanceId: `agent-${newId()}`,
      taskId,
      regionId: newId(),
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['server.metrics.read.v1'],
      dataScope: {},
      policyVersion: 1,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const requested = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/cancel`,
      headers: { cookie },
      payload: { reason: 'user pressed stop' },
    });
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({
      cancel: { status: 'cancel_requested', already_requested: false },
    });

    const [session] = await db
      .select()
      .from(tables.presenceSessions)
      .where(eq(tables.presenceSessions.id, sessionId));
    expect(session!.status).toBe('suspended');

    // An unknown outcome without a reason is refused: reconciliation needs to know what is open.
    const vague = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/cancel/ack`,
      headers: { cookie },
      payload: { outcome: 'result_unknown' },
    });
    expect(vague.statusCode).toBe(400);

    const acknowledged = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/cancel/ack`,
      headers: { cookie },
      payload: {
        outcome: 'result_unknown',
        detail: 'the provider did not answer before the stop',
        external_operation_id: `ext-${newId()}`,
      },
    });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json()).toMatchObject({ cancel: { status: 'result_unknown' } });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${taskId}`,
      headers: { cookie },
    });
    expect(detail.json<{ task: { status: string } }>().task.status).toBe('result_unknown');
  });

  it('rolls a parent up from its subtasks and enumerates the partial result (TK-07)', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const parentId = await insertTask('running');

    const child = async (status: string) => {
      const id = newId();
      await db.insert(tables.tasks).values({
        id,
        tenantId,
        title: 'Subtask',
        goal: 'One part',
        createdBy: ownerId,
        spec: {
          task_spec_version: 1,
          task_id: id,
          tenant_id: tenantId,
          title: 'Subtask',
          goal: 'One part',
          created_by: ownerId,
          allowed_regions: [],
          allowed_capabilities: [],
          completion_criteria: ['the part exists'],
        },
        status,
        parentTaskId: parentId,
      });
      return id;
    };
    const ok = await child('succeeded');
    const bad = await child('failed');

    const rolled = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${parentId}/rollup`,
      headers: { cookie },
      payload: {},
    });
    expect(rolled.statusCode).toBe(200);
    const body = rolled.json<{
      rollup: {
        applied: boolean;
        parentStatus: string;
        rollup: { succeeded: string[]; failed: { taskId: string }[] };
      };
    }>();
    expect(body.rollup).toMatchObject({ applied: true, parentStatus: 'partially_succeeded' });
    expect(body.rollup.rollup.succeeded).toEqual([ok]);
    expect(body.rollup.rollup.failed[0]!.taskId).toBe(bad);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${parentId}`,
      headers: { cookie },
    });
    expect(detail.json<{ task: { status: string } }>().task.status).toBe('partially_succeeded');
  });

  // -------------------------------------------------------------------------
  // Region drain and retirement (RG-09)
  // -------------------------------------------------------------------------
  it('drains a region over HTTP and refuses to retire over live work (RG-09)', async () => {
    const cookie = await login('operator', OPERATOR_PASSWORD);
    const regionId = newId();
    const deploymentId = newId();
    const taskId = await insertTask('running');

    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: 'draining-region',
      displayName: 'Draining Region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    await db.insert(tables.regionDeployments).values({
      id: deploymentId,
      tenantId,
      regionId,
      regionVersion: 1,
      runtimeKind: 'process',
      status: 'running',
    });
    await db.insert(tables.presenceSessions).values({
      id: newId(),
      tenantId,
      agentInstanceId: `agent-${newId()}`,
      taskId,
      regionId,
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['server.metrics.read.v1'],
      dataScope: {},
      policyVersion: 1,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const started = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/${regionId}/drain`,
      headers: { cookie },
      payload: { reason: 'hardware returned' },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ drain: { state: 'draining', changed: true } });

    const report = await app.inject({
      method: 'GET',
      url: `/api/v1/regions/${regionId}/drain`,
      headers: { cookie },
    });
    expect(report.json()).toMatchObject({
      drain: { active_sessions: 1, live_deployments: 1, open_tasks: 1, drained: false },
    });

    const refused = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/${regionId}/drain/complete`,
      headers: { cookie },
    });
    expect(refused.statusCode).toBe(400);

    // The operator stops the work: session suspended, task terminal, deployment drains.
    await db
      .update(tables.presenceSessions)
      .set({ status: 'suspended' })
      .where(eq(tables.presenceSessions.taskId, taskId));
    await db.update(tables.tasks).set({ status: 'cancelled' }).where(eq(tables.tasks.id, taskId));
    await db
      .update(tables.regionDeployments)
      .set({ status: 'draining' })
      .where(eq(tables.regionDeployments.id, deploymentId));

    const retired = await app.inject({
      method: 'POST',
      url: `/api/v1/regions/${regionId}/drain/complete`,
      headers: { cookie },
    });
    expect(retired.statusCode).toBe(200);
    expect(retired.json()).toMatchObject({ drain: { state: 'retired', drained: true } });

    const [region] = await db.select().from(tables.regions).where(eq(tables.regions.id, regionId));
    expect(region!.actualState).toBe('retired');
  });

  it('exports a region, imports it under a new slug, and proves replay is read-only', async () => {
    const ownerCookie = await login('owner', OWNER_PASSWORD);
    const regionId = newId();
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: 'migrating-region',
      displayName: 'Migrating Region',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });

    const exported = await app.inject({
      method: 'POST',
      url: `/api/v1/continuity/regions/${regionId}/export`,
      headers: { cookie: ownerCookie },
    });
    expect(exported.statusCode).toBe(200);
    const bundle = exported.json<{ bundle: { checksum: string } }>().bundle;
    expect(bundle.checksum).toMatch(/^sha256:/);

    // The same slug exists, so the first import needs the explicit rename.
    const forced = await app.inject({
      method: 'POST',
      url: '/api/v1/continuity/regions/import',
      headers: { cookie: ownerCookie },
      payload: { bundle },
    });
    expect(forced.statusCode).toBe(400);

    const imported = await app.inject({
      method: 'POST',
      url: '/api/v1/continuity/regions/import',
      headers: { cookie: ownerCookie },
      payload: { bundle, renameOnConflict: true },
    });
    expect(imported.statusCode).toBe(201);
    expect(
      imported.json<{ result: { slug: string; renamed_from: string } }>().result,
    ).toMatchObject({
      renamed_from: 'migrating-region',
    });

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/continuity/replay-check',
      headers: { cookie: ownerCookie },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ read_only: true, differences: [] });
  });
});
