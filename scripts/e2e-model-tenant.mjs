#!/usr/bin/env node
/**
 * Temporary tenant fixture for the deployed model-connection browser check.
 *
 * It creates an isolated tenant, one owner and one agent so the browser check never writes into
 * the operator's tenant. Cleanup removes the tenant, its events and its vault material.
 */

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

const appRoot = process.env.WH_APP_ROOT ?? '/srv/world-harness/app';
const { createDb, cleanTenant, tables } = await import(`${appRoot}/packages/events/dist/index.js`);
const { ensureBootstrap } = await import(`${appRoot}/apps/server/dist/main.js`);

const slug = process.env.E2E_TENANT_SLUG;
const password = process.env.E2E_TENANT_PASSWORD;
const vaultDir = process.env.WH_VAULT_DIR ?? join(appRoot, '.data/vault');
if (!slug || !password) throw new Error('E2E_TENANT_SLUG and E2E_TENANT_PASSWORD are required');

const pool = new Pool({
  host: process.env.WH_DB_HOST ?? '127.0.0.1',
  port: Number(process.env.WH_DB_PORT ?? 5432),
  database: process.env.WH_DB_NAME ?? 'world_harness',
  user: process.env.WH_DB_USER ?? 'wh_owner',
  password: process.env.WH_DB_PASSWORD,
  max: 2,
});
const db = createDb(pool);

try {
  if (process.argv[2] === 'cleanup') {
    const [tenant] = await db
      .select({ id: tables.tenants.id })
      .from(tables.tenants)
      .where(eq(tables.tenants.slug, slug))
      .limit(1);
    if (tenant === undefined) {
      console.log(JSON.stringify({ cleaned: false, reason: 'tenant not found' }));
    } else {
      const secrets = await db
        .select({ id: tables.secretsMetadata.id })
        .from(tables.secretsMetadata)
        .where(eq(tables.secretsMetadata.tenantId, tenant.id));
      await cleanTenant(db, tenant.id);
      for (const secret of secrets) {
        await rm(join(vaultDir, `${secret.id}.secret`), { force: true });
      }
      console.log(JSON.stringify({ cleaned: true, secrets: secrets.length }));
    }
  } else {
    const username = process.env.E2E_TENANT_USERNAME ?? `e2e-model-${randomUUID().slice(-8)}`;
    const boot = await ensureBootstrap(db, {
      tenantSlug: slug,
      username,
      password,
      displayName: 'E2E model connection',
    });
    const definitionId = randomUUID();
    const agentId = randomUUID();
    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId: boot.tenantId,
      slug: 'connected-agent',
      displayName: '接入验证智能体',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentDefinitionVersions).values({
      tenantId: boot.tenantId,
      agentDefinitionId: definitionId,
      versionNo: 1,
      role: 'worker',
      definition: { model_policy: { profile_ref: 'default' } },
      publishedAt: new Date(),
      publishedBy: boot.userId,
    });
    await db.insert(tables.agentInstances).values({
      id: agentId,
      tenantId: boot.tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'idle',
    });
    console.log(
      JSON.stringify({
        tenant_slug: slug,
        tenant_id: boot.tenantId,
        user_id: boot.userId,
        username,
        agent_id: agentId,
      }),
    );
  }
} finally {
  await pool.end();
}
