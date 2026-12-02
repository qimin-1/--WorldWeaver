/**
 * Vault tests (§23.1, §23.2, §44.6).
 *
 * Two layers:
 *  - the encrypted file provider is tested against the filesystem (round-trip, wrong key,
 *    traversal-shaped reference) — no database;
 *  - metadata and grants are tested against real PostgreSQL, because the guarantees that matter
 *    (one-shot use, binding, revocation) are enforced by rows and locks.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import { EncryptedFileSecretProvider, VaultConfigurationError } from './encrypted-file-provider.js';
import { InMemorySecretProvider } from './memory-provider.js';
import {
  GrantRefusedError,
  consumeGrant,
  grantsForTask,
  issueGrant,
  revokeGrant,
} from './grants.js';
import { createSecret, listSecrets, revokeSecret, rotateSecret } from './registry.js';
import { assertNoMaterial, findMaterialLeak, maskSecret } from './redaction.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe('encrypted file provider (§23.1)', () => {
  let directory: string;
  let provider: EncryptedFileSecretProvider;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'wh-vault-'));
    provider = new EncryptedFileSecretProvider({ directory, key: randomBytes(32) });
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('round-trips material without storing it in clear', async () => {
    const material = 'sk-test-0123456789abcdef';
    await provider.create('ref-1', material);

    const onDisk = readFileSync(join(directory, 'ref-1.secret'), 'utf8');
    expect(onDisk.startsWith('v1.')).toBe(true);
    expect(onDisk).not.toContain(material);
    expect(await provider.read('ref-1')).toBe(material);
  });

  it('refuses a key of the wrong length instead of truncating it', () => {
    expect(() => new EncryptedFileSecretProvider({ directory, key: randomBytes(16) })).toThrow(
      VaultConfigurationError,
    );
  });

  it('fails to decrypt with a different key', async () => {
    await provider.create('ref-2', 'top-secret-material');
    const other = new EncryptedFileSecretProvider({ directory, key: randomBytes(32) });
    await expect(other.read('ref-2')).rejects.toBeDefined();
  });

  it('rejects a reference that could escape the directory', async () => {
    await expect(provider.create('../../etc/passwd', 'x')).rejects.toBeDefined();
    await expect(provider.read('../secrets')).rejects.toBeDefined();
  });

  it('rotation replaces the value under the same reference', async () => {
    await provider.create('ref-3', 'first-value');
    await provider.rotate('ref-3', 'second-value');
    expect(await provider.read('ref-3')).toBe('second-value');
  });

  it('removal destroys the material', async () => {
    await provider.create('ref-4', 'value-to-remove');
    await provider.remove('ref-4');
    await expect(provider.read('ref-4')).rejects.toBeDefined();
  });
});

describe('redaction (§43.8)', () => {
  it('masks a value down to a recognisable tail', () => {
    expect(maskSecret('sk-live-abcdefghijkl')).toBe('••••••••ijkl');
    expect(maskSecret('short')).toBe('••••••••');
  });

  it('detects material in a payload but ignores short values', () => {
    expect(
      findMaterialLeak({ note: 'token sk-live-abcdefghijkl here' }, ['sk-live-abcdefghijkl']),
    ).toBe('sk-live-abcdefghijkl');
    expect(findMaterialLeak({ note: 'abc' }, ['abc'])).toBeNull();
    expect(() =>
      assertNoMaterial({ payload: 'x sk-live-abcdefghijkl y' }, ['sk-live-abcdefghijkl'], 'test'),
    ).toThrow(/would have been written/);
  });
});

describe.skipIf(!hasTestDatabase)('secret registry and grants (§23.2)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
  });

  async function seedSecret(material: string) {
    return db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider: new InMemorySecretProvider() },
        {
          tenantId,
          name: `secret-${newId().slice(-8)}`,
          material,
          scopes: ['sim.payment'],
          actorId: 'user-1',
          nowMs: Date.now(),
        },
      ),
    );
  }

  it('stores metadata only, never the material', async () => {
    const material = 'sk-live-0123456789abcdef';
    const secret = await seedSecret(material);

    const rows = await db
      .select()
      .from(tables.secretsMetadata)
      .where(eq(tables.secretsMetadata.id, secret.secret_id));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain(material);

    const events = await db
      .select()
      .from(tables.events)
      .where(
        and(eq(tables.events.tenantId, tenantId), eq(tables.events.eventType, 'secret.created')),
      );
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.data)).not.toContain(material);
  });

  it('lists metadata without a material field', async () => {
    await seedSecret('sk-live-aaaaaaaaaaaaaaaa');
    const listed = await listSecrets(db, tenantId);
    expect(listed).toHaveLength(1);
    expect(Object.keys(listed[0]!)).not.toContain('material');
    expect(JSON.stringify(listed)).not.toContain('sk-live-aaaaaaaaaaaaaaaa');
  });

  it('resolves material once and refuses a second use', async () => {
    const provider = new InMemorySecretProvider();
    const material = 'sk-live-bbbbbbbbbbbbbbbb';
    const secret = await db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider },
        { tenantId, name: 'payment-token', material, actorId: 'user-1', nowMs: Date.now() },
      ),
    );
    const taskId = newId();

    const grant = await db.transaction(async (tx) =>
      issueGrant(
        tx,
        { provider },
        {
          tenantId,
          secretId: secret.secret_id,
          taskId,
          capability: 'payment.recharge.execute.v1',
          targetService: 'sim.payment',
          maxUses: 1,
          ttlMs: 60_000,
          actorId: 'user-1',
          nowMs: Date.now(),
        },
      ),
    );

    const resolved = await db.transaction(async (tx) =>
      consumeGrant(
        tx,
        { provider },
        {
          tenantId,
          grantId: grant.grant_id,
          taskId,
          capability: 'payment.recharge.execute.v1',
          targetService: 'sim.payment',
          nowMs: Date.now(),
        },
      ),
    );
    expect(resolved.material).toBe(material);
    expect(resolved.grant.used_count).toBe(1);

    await expect(
      db.transaction(async (tx) =>
        consumeGrant(
          tx,
          { provider },
          {
            tenantId,
            grantId: grant.grant_id,
            taskId,
            capability: 'payment.recharge.execute.v1',
            targetService: 'sim.payment',
            nowMs: Date.now(),
          },
        ),
      ),
    ).rejects.toMatchObject({ refusal: 'GRANT_EXHAUSTED' });
  });

  it('refuses a grant used for a different task, capability or service', async () => {
    const provider = new InMemorySecretProvider();
    const secret = await db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider },
        {
          tenantId,
          name: 'bound-token',
          material: 'sk-live-cccccccccccccccc',
          actorId: 'u',
          nowMs: Date.now(),
        },
      ),
    );
    const taskId = newId();
    const grant = await db.transaction(async (tx) =>
      issueGrant(
        tx,
        { provider },
        {
          tenantId,
          secretId: secret.secret_id,
          taskId,
          capability: 'payment.recharge.execute.v1',
          targetService: 'sim.payment',
          maxUses: 1,
          ttlMs: 60_000,
          actorId: 'u',
          nowMs: Date.now(),
        },
      ),
    );

    for (const attempt of [
      { taskId: newId(), capability: 'payment.recharge.execute.v1', targetService: 'sim.payment' },
      { taskId, capability: 'server.service.restart.v1', targetService: 'sim.payment' },
      { taskId, capability: 'payment.recharge.execute.v1', targetService: 'other' },
    ]) {
      await expect(
        db.transaction(async (tx) =>
          consumeGrant(
            tx,
            { provider },
            { tenantId, grantId: grant.grant_id, nowMs: Date.now(), ...attempt },
          ),
        ),
        JSON.stringify(attempt),
      ).rejects.toBeInstanceOf(GrantRefusedError);
    }
  });

  it('a revoked grant cannot be used, and revoked secrets destroy the material', async () => {
    const provider = new InMemorySecretProvider();
    const secret = await db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider },
        {
          tenantId,
          name: 'revocable',
          material: 'sk-live-dddddddddddddddd',
          actorId: 'u',
          nowMs: Date.now(),
        },
      ),
    );
    const taskId = newId();
    const grant = await db.transaction(async (tx) =>
      issueGrant(
        tx,
        { provider },
        {
          tenantId,
          secretId: secret.secret_id,
          taskId,
          capability: 'payment.recharge.execute.v1',
          targetService: 'sim.payment',
          maxUses: 3,
          ttlMs: 60_000,
          actorId: 'u',
          nowMs: Date.now(),
        },
      ),
    );

    const revoked = await db.transaction(async (tx) =>
      revokeGrant(tx, {
        tenantId,
        grantId: grant.grant_id,
        actorId: 'u',
        reason: 'test',
        nowMs: Date.now(),
      }),
    );
    expect(revoked).toBe(true);

    await expect(
      db.transaction(async (tx) =>
        consumeGrant(
          tx,
          { provider },
          {
            tenantId,
            grantId: grant.grant_id,
            taskId,
            capability: 'payment.recharge.execute.v1',
            targetService: 'sim.payment',
            nowMs: Date.now(),
          },
        ),
      ),
    ).rejects.toMatchObject({ refusal: 'GRANT_REVOKED' });

    const rotatedProvider = provider;
    await db.transaction(async (tx) =>
      rotateSecret(
        tx,
        { provider: rotatedProvider },
        {
          tenantId,
          secretId: secret.secret_id,
          material: 'sk-live-eeeeeeeeeeeeeeee',
          actorId: 'u',
          nowMs: Date.now(),
        },
      ),
    );
    await db.transaction(async (tx) =>
      revokeSecret(
        tx,
        { provider: rotatedProvider },
        { tenantId, secretId: secret.secret_id, actorId: 'u', reason: 'done', nowMs: Date.now() },
      ),
    );

    const listed = await listSecrets(db, tenantId);
    expect(listed[0]!.revoked_at).not.toBeNull();
    // Material is destroyed, not merely marked: a new grant cannot resolve it.
    await expect(
      db.transaction(async (tx) =>
        issueGrant(
          tx,
          { provider },
          {
            tenantId,
            secretId: secret.secret_id,
            taskId,
            capability: 'payment.recharge.execute.v1',
            targetService: 'sim.payment',
            maxUses: 1,
            ttlMs: 60_000,
            actorId: 'u',
            nowMs: Date.now(),
          },
        ),
      ),
    ).rejects.toMatchObject({ refusal: 'SECRET_REVOKED' });
  });

  it('records grant use as metadata, without material', async () => {
    const provider = new InMemorySecretProvider();
    const material = 'sk-live-ffffffffffffffff';
    const secret = await db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider },
        { tenantId, name: 'audited', material, actorId: 'u', nowMs: Date.now() },
      ),
    );
    const taskId = newId();
    const grant = await db.transaction(async (tx) =>
      issueGrant(
        tx,
        { provider },
        {
          tenantId,
          secretId: secret.secret_id,
          taskId,
          capability: 'payment.recharge.execute.v1',
          targetService: 'sim.payment',
          maxUses: 2,
          ttlMs: 60_000,
          actorId: 'u',
          nowMs: Date.now(),
        },
      ),
    );
    await db.transaction(async (tx) =>
      consumeGrant(
        tx,
        { provider },
        {
          tenantId,
          grantId: grant.grant_id,
          taskId,
          capability: 'payment.recharge.execute.v1',
          targetService: 'sim.payment',
          nowMs: Date.now(),
        },
      ),
    );

    const events = await db
      .select()
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId));
    const used = events.filter((row) => row.eventType === 'secret.used');
    expect(used).toHaveLength(1);
    expect(JSON.stringify(events.map((row) => row.data))).not.toContain(material);

    const listed = await grantsForTask(db, tenantId, taskId);
    expect(listed[0]!.used_count).toBe(1);
    expect(listed[0]!.max_uses).toBe(2);
  });
});
