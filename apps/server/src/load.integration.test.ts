/**
 * Global pause under load (WH-SPEC-001 §4.10, §46.2, §47.10; acceptance UI-06).
 *
 * The stop control must not depend on the projection, a scheduled job, or a model call: while the
 * world is stopped, every work-start attempt is refused, the read model stays available, repeated
 * stop requests are idempotent, and control-plane operations (cancel) still run. This test fires
 * those requests concurrently through Fastify's real pipeline, so a shared lock or blocked event
 * loop would show up as a failure or a timeout rather than being papered over.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { newId } from '@world-harness/protocol';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';

import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { loadConfig } from '@world-harness/kernel';

import { buildServer, ensureBootstrap } from './main.js';
import { clearSimulationCache } from './simulations.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const OWNER_PASSWORD = ['load', 'only', 'owner', 'passphrase'].join('-');

describe.skipIf(!hasTestDatabase)('global pause under load (UI-06)', () => {
  let pool: Pool;
  let db: Db;
  let app: FastifyInstance;
  let tenantId: string;
  let ownerId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 6 });
    db = createDb(pool);

    const config = loadConfig({
      NODE_ENV: 'development',
      WH_DB_HOST: '127.0.0.1',
      WH_DB_NAME: 'world_harness_test',
      WH_DB_USER: 'wh_owner',
      WH_DB_PASSWORD: OWNER_PASSWORD,
      WH_SESSION_SECRET: ['session', 'secret', 'value', 'y'.repeat(20)].join('-'),
    });

    app = await buildServer({ config, pool, db });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    if (tenantId === undefined) {
      const boot = await ensureBootstrap(db, {
        tenantSlug: 'load-tenant',
        username: 'load-owner',
        password: OWNER_PASSWORD,
      });
      tenantId = boot.tenantId;
      ownerId = boot.userId;
    }

    await pool.query('DELETE FROM auth_sessions WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM global_controls WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM tasks WHERE tenant_id = $1', [tenantId]);
    clearSimulationCache();
  });

  async function login(): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'load-owner', password: OWNER_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((item) => item.name === 'wh_session');
    return `${cookie!.name}=${cookie!.value}`;
  }

  async function stop(cookie: string) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/control/stop',
      headers: { cookie },
      payload: { reason: 'load test' },
    });
  }

  it('refuses 60 concurrent work starts while stopped, and keeps reads and stop idempotent', async () => {
    const cookie = await login();
    expect((await stop(cookie)).statusCode).toBe(200);

    const started = Date.now();

    const [starts, reads, stops] = await Promise.all([
      Promise.all(
        Array.from({ length: 60 }, () =>
          app.inject({
            method: 'GET',
            url: '/api/v1/control/may-start-work',
            headers: { cookie },
          }),
        ),
      ),
      Promise.all(
        Array.from({ length: 40 }, () =>
          app.inject({
            method: 'GET',
            url: '/api/v1/world/projection',
            headers: { cookie },
          }),
        ),
      ),
      Promise.all(Array.from({ length: 20 }, () => stop(cookie))),
    ]);

    const elapsedMs = Date.now() - started;

    for (const response of starts) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
    }
    for (const response of reads) {
      expect(response.statusCode).toBe(200);
      expect(response.json<{ permissions: { is_stopped: boolean } }>().permissions.is_stopped).toBe(
        true,
      );
    }
    for (const response of stops) {
      expect(response.statusCode).toBe(200);
    }

    // A stopped world must not degrade into a queue of blocked requests: the projection stayed
    // readable and every gate answered. Generous bound, but it catches a shared-lock regression.
    expect(elapsedMs).toBeLessThan(15_000);

    const resumed = await app.inject({
      method: 'POST',
      url: '/api/v1/control/resume',
      headers: { cookie },
      payload: { reason: 'load test finished' },
    });
    expect(resumed.statusCode).toBe(200);

    const allowed = await app.inject({
      method: 'GET',
      url: '/api/v1/control/may-start-work',
      headers: { cookie },
    });
    expect(allowed.statusCode).toBe(200);
  });

  it('still cancels a queued task while the world is stopped', async () => {
    const cookie = await login();
    const taskId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'Queued before the stop',
      goal: 'Be cancellable',
      createdBy: ownerId,
      spec: {
        task_spec_version: 1,
        task_id: taskId,
        tenant_id: tenantId,
        title: 'Queued before the stop',
        goal: 'Be cancellable',
        created_by: ownerId,
        allowed_regions: [],
        allowed_capabilities: [],
        completion_criteria: ['stopped'],
      },
      status: 'queued',
    });
    await stop(cookie);

    const cancels = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: 'POST',
          url: `/api/v1/tasks/${taskId}/cancel`,
          headers: { cookie },
          payload: { reason: 'stop everything' },
        }),
      ),
    );

    for (const response of cancels) expect(response.statusCode).toBe(200);
    expect(cancels.map((response) => response.json().cancel.status)).toContain('cancelled');

    const [row] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, taskId));
    expect(row!.status).toBe('cancelled');
  });
});
