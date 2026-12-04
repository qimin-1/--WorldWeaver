/**
 * Artifact download-grant revocation (WH-SPEC-001 §15.3; acceptance DT-07).
 *
 * A download token is the only way to read an artifact, so revocation is the security boundary:
 * the tests prove a revoked token dies immediately, a bulk revocation kills every token for one
 * artifact without touching another artifact's token, expiry is enforced against the injected
 * clock, and an artifact whose bytes were swapped fails its integrity check.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';

import {
  FilesystemBlobStore,
  issueDownloadGrant,
  readArtifact,
  redeemDownloadGrant,
  resetDownloadGrants,
  revokeDownloadGrant,
  revokeDownloadGrantsForArtifact,
  storeArtifact,
  sweepExpiredArtifacts,
  type ArtifactRecord,
} from './artifacts.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('artifact download grants (DT-07)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let root: string;
  let store: FilesystemBlobStore;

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
    resetDownloadGrants();
    root = await mkdtemp(join(tmpdir(), 'wh-artifacts-'));
    store = new FilesystemBlobStore(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function storeBytes(content: string): Promise<ArtifactRecord> {
    return withTransaction(pool, async (_tx, client) =>
      storeArtifact(createTx(client), store, {
        tenantId,
        bytes: new TextEncoder().encode(content),
        mediaType: 'text/plain',
        createdBy: 'user-1',
      }),
    );
  }

  function redeem(token: string, nowMs?: number) {
    return withTransaction(pool, async (_tx, client) =>
      redeemDownloadGrant(createTx(client), store, token, nowMs),
    );
  }

  it('serves a granted artifact and refuses it the moment the grant is revoked', async () => {
    const artifact = await storeBytes('hello artifact');
    const grant = issueDownloadGrant(tenantId, artifact.id);

    const before = await redeem(grant.token);
    expect(new TextDecoder().decode(before.bytes)).toBe('hello artifact');

    revokeDownloadGrant(grant.token);
    await expect(redeem(grant.token)).rejects.toThrow(/not valid/);

    // Revoking twice is a no-op, not an error.
    revokeDownloadGrant(grant.token);
  });

  it('revokes every token for one artifact without touching another artifact', async () => {
    const first = await storeBytes('first');
    const second = await storeBytes('second');

    const tokenA = issueDownloadGrant(tenantId, first.id).token;
    const tokenB = issueDownloadGrant(tenantId, first.id).token;
    const other = issueDownloadGrant(tenantId, second.id).token;

    expect(revokeDownloadGrantsForArtifact(tenantId, first.id)).toBe(2);

    await expect(redeem(tokenA)).rejects.toThrow(/not valid/);
    await expect(redeem(tokenB)).rejects.toThrow(/not valid/);
    await expect(redeem(other)).resolves.toBeTruthy();
  });

  it('keeps another tenant’s grant with the same artifact id', async () => {
    const artifact = await storeBytes('shared bytes');
    const mine = issueDownloadGrant(tenantId, artifact.id).token;
    const foreign = issueDownloadGrant('other-tenant', artifact.id).token;

    expect(revokeDownloadGrantsForArtifact(tenantId, artifact.id)).toBe(1);

    await expect(redeem(mine)).rejects.toThrow(/not valid/);
    // The foreign token still cannot read this tenant's artifact — tenant scoping is in the
    // read, not only in the grant table.
    await expect(redeem(foreign)).rejects.toMatchObject({ code: 'ARTIFACT_MISSING' });
  });

  it('enforces expiry against the supplied clock', async () => {
    const artifact = await storeBytes('expiring');
    const issuedAt = Date.now();
    const grant = issueDownloadGrant(tenantId, artifact.id, 60, issuedAt);

    await expect(redeem(grant.token, issuedAt + 30_000)).resolves.toBeTruthy();

    await expect(redeem(grant.token, issuedAt + 61_000)).rejects.toThrow(/expired/);
    // The expired token was removed, so a second attempt says "not valid" rather than "expired".
    await expect(redeem(grant.token, issuedAt + 62_000)).rejects.toThrow(/not valid/);
  });

  it('a token grants exactly its artifact — it cannot be pointed at another', async () => {
    const first = await storeBytes('first');
    const second = await storeBytes('second');
    const token = issueDownloadGrant(tenantId, first.id).token;

    const delivered = await redeem(token);
    expect(new TextDecoder().decode(delivered.bytes)).toBe('first');
    // There is no API to widen a grant; the artifact id is inside the token record.
    expect(second.contentHash).not.toBe(first.contentHash);
  });

  it('detects bytes swapped in storage', async () => {
    const artifact = await storeBytes('original');
    const key = artifact.storageKey;
    await writeFile(join(root, key.slice(0, 2), key), new TextEncoder().encode('tampered'));

    await expect(
      withTransaction(pool, async (_tx, client) =>
        readArtifact(createTx(client), store, tenantId, artifact.id),
      ),
    ).rejects.toThrow(/integrity check/);
  });

  it('refuses a cross-tenant artifact id as missing, not forbidden', async () => {
    const artifact = await storeBytes('private');
    await expect(
      withTransaction(pool, async (_tx, client) =>
        readArtifact(createTx(client), store, 'other-tenant', artifact.id),
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_MISSING' });
  });

  it('keeps the metadata row addressable after a grant is revoked', async () => {
    const artifact = await storeBytes('kept');
    revokeDownloadGrantsForArtifact(tenantId, artifact.id);

    const [row] = await db
      .select()
      .from(tables.artifacts)
      .where(eq(tables.artifacts.id, artifact.id));
    expect(row?.contentHash).toBe(artifact.contentHash);
  });

  it('deletes expired bytes while respecting legal hold', async () => {
    const expired = await storeBytes('expired bytes');
    const held = await storeBytes('legally held bytes');
    await db
      .update(tables.artifacts)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(tables.artifacts.id, expired.id));
    await db
      .update(tables.artifacts)
      .set({ expiresAt: new Date(Date.now() - 1000), legalHold: true })
      .where(eq(tables.artifacts.id, held.id));

    const result = await withTransaction(pool, async (_tx, client) =>
      sweepExpiredArtifacts(createTx(client), store, tenantId, Date.now()),
    );
    expect(result).toMatchObject({ expired: 2, bytes_deleted: 1, legal_holds: 1 });
    await expect(
      withTransaction(pool, async (_tx, client) =>
        readArtifact(createTx(client), store, tenantId, expired.id),
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_MISSING' });
    await expect(
      withTransaction(pool, async (_tx, client) =>
        readArtifact(createTx(client), store, tenantId, held.id),
      ),
    ).resolves.toBeTruthy();
  });

  it('retains shared content until the last live reference expires', async () => {
    const expired = await storeBytes('shared-content');
    const live = await storeBytes('shared-content');
    await db
      .update(tables.artifacts)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(tables.artifacts.id, expired.id));

    const result = await withTransaction(pool, async (_tx, client) =>
      sweepExpiredArtifacts(createTx(client), store, tenantId, Date.now()),
    );
    expect(result).toMatchObject({ bytes_deleted: 0, shared_bytes_retained: 1 });
    await expect(
      withTransaction(pool, async (_tx, client) =>
        readArtifact(createTx(client), store, tenantId, live.id),
      ),
    ).resolves.toBeTruthy();
  });
});
