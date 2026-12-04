import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { eq } from 'drizzle-orm';

import { cleanTenant, createDb, tables } from '@world-harness/events';
import { newId } from '@world-harness/protocol';
import {
  FilesystemBlobStore,
  issueDownloadGrant,
  redeemDownloadGrant,
  resetDownloadGrants,
  sha256Hex,
} from '@world-harness/artifacts';
import {
  approveDataTransfer,
  completeDataTransfer,
  executeAccountDeletion,
  requestAccountDeletion,
  requestDataTransfer,
} from './data-lifecycle.js';

const url = process.env.WH_TEST_DATABASE_URL;
const SYNTHETIC_BYTES = new TextEncoder().encode('synthetic');
const SYNTHETIC_HASH = sha256Hex(SYNTHETIC_BYTES);
describe.skipIf(!url)('data lifecycle (§51.5–51.6)', () => {
  const pool = new Pool({ connectionString: url, max: 2 });
  const db = createDb(pool);
  const tenantId = `data-lifecycle-${newId()}`;
  const userId = newId();
  const otherOwner = newId();
  const regionA = newId();
  const regionB = newId();
  const artifactId = newId();
  let blobRoot: string;

  beforeEach(async () => {
    resetDownloadGrants();
    blobRoot = await mkdtemp(join(tmpdir(), 'wh-data-delete-'));
    await new FilesystemBlobStore(blobRoot).put(SYNTHETIC_HASH, SYNTHETIC_BYTES);
    await cleanTenant(db, tenantId);
    await db
      .insert(tables.tenants)
      .values({ id: tenantId, slug: tenantId, displayName: 'Data lifecycle test' });
    await db.insert(tables.users).values([
      {
        id: userId,
        tenantId,
        username: 'deletion-target',
        passwordHash: 'not-a-real-hash',
        displayName: 'Target',
        role: 'operator',
      },
      {
        id: otherOwner,
        tenantId,
        username: 'remaining-owner',
        passwordHash: 'not-a-real-hash',
        displayName: 'Owner',
        role: 'owner',
      },
    ]);
    await db.insert(tables.regions).values([
      {
        id: regionA,
        tenantId,
        slug: 'source',
        displayName: 'Source',
        kind: 'virtual',
        desiredState: 'active',
        actualState: 'active',
        health: 'healthy',
      },
      {
        id: regionB,
        tenantId,
        slug: 'target',
        displayName: 'Target',
        kind: 'virtual',
        desiredState: 'active',
        actualState: 'active',
        health: 'healthy',
      },
    ]);
    await db.insert(tables.regionVersions).values({
      tenantId,
      regionId: regionA,
      versionNo: 1,
      bundle: { memory_policy: { cross_region_sharing: false } },
    });
    await db.insert(tables.artifacts).values({
      id: artifactId,
      tenantId,
      contentHash: SYNTHETIC_HASH,
      storageKey: SYNTHETIC_HASH,
      mediaType: 'text/plain',
      sizeBytes: 1,
      createdBy: userId,
      sensitivity: 'private',
    });
    await db.insert(tables.memories).values({
      id: newId(),
      tenantId,
      ownerId: userId,
      content: 'synthetic preference',
      createdBy: userId,
      status: 'active',
      scope: 'user',
      kind: 'semantic',
      validFrom: new Date(),
    });
    await db.insert(tables.authSessions).values({
      id: newId(),
      tenantId,
      userId,
      tokenHash: 'b'.repeat(64),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
    });
  });
  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  it('previews, rejects hash tampering, executes deletion and reports every data class', async () => {
    const requested = await db.transaction((tx) =>
      requestAccountDeletion(tx, { tenantId, targetUserId: userId, requestedBy: otherOwner }),
    );
    expect(requested.preview.items.map((item) => item.type)).toContain('events');
    expect(requested.preview.retention.retention_days).toBe(30);
    await expect(
      db.transaction((tx) =>
        executeAccountDeletion(tx, new FilesystemBlobStore(blobRoot), {
          tenantId,
          requestId: requested.request_id,
          actorId: otherOwner,
          confirmationHash: 'wrong',
        }),
      ),
    ).rejects.toThrow(/scope changed/);
    const grant = issueDownloadGrant(tenantId, artifactId, 300);
    const download = () =>
      db.transaction((tx) =>
        redeemDownloadGrant(tx, new FilesystemBlobStore(blobRoot), grant.token),
      );
    await expect(download()).resolves.toMatchObject({ mediaType: 'text/plain' });
    const result = await db.transaction((tx) =>
      executeAccountDeletion(tx, new FilesystemBlobStore(blobRoot), {
        tenantId,
        requestId: requested.request_id,
        actorId: otherOwner,
        confirmationHash: requested.preview.confirmation_hash,
      }),
    );
    expect(result.items).toEqual(
      expect.arrayContaining([
        { type: 'memory', status: 'deleted', count: 1 },
        { type: 'sessions', status: 'revoked', count: 1 },
        { type: 'account', status: 'anonymized_and_disabled', count: 1 },
      ]),
    );
    await expect(download()).rejects.toThrow(/not valid/);
    const [user] = await db.select().from(tables.users).where(eq(tables.users.id, userId));
    expect(user?.status).toBe('deleted');
    expect(user?.username).toBe(`deleted-${userId}`);
  });

  it('blocks deleting the last active owner', async () => {
    await db
      .update(tables.users)
      .set({ role: 'owner', status: 'active' })
      .where(eq(tables.users.id, userId));
    await db.update(tables.users).set({ status: 'deleted' }).where(eq(tables.users.id, otherOwner));
    const requested = await db.transaction((tx) =>
      requestAccountDeletion(tx, { tenantId, targetUserId: userId, requestedBy: userId }),
    );
    await expect(
      db.transaction((tx) =>
        executeAccountDeletion(tx, new FilesystemBlobStore(blobRoot), {
          tenantId,
          requestId: requested.request_id,
          actorId: userId,
          confirmationHash: requested.preview.confirmation_hash,
        }),
      ),
    ).rejects.toThrow(/last-owner/);
  });

  it('requires approval for a private cross-region artifact and records the transfer evidence', async () => {
    const requested = await db.transaction((tx) =>
      requestDataTransfer(tx, {
        tenantId,
        artifactId,
        fromRegionId: regionA,
        toRegionId: regionB,
        purpose: 'diagnose a synthetic report',
        requestedBy: userId,
      }),
    );
    expect(requested.status).toBe('awaiting_user');
    await expect(
      db.transaction((tx) =>
        approveDataTransfer(tx, { tenantId, transferId: requested.id, actorId: userId }),
      ),
    ).rejects.toThrow(/approve itself/);
    const approved = await db.transaction((tx) =>
      approveDataTransfer(tx, { tenantId, transferId: requested.id, actorId: otherOwner }),
    );
    expect(approved.status).toBe('approved');
    const reference = await db.transaction((tx) =>
      completeDataTransfer(tx, { tenantId, transferId: requested.id, actorId: otherOwner }),
    );
    expect(reference).toMatchObject({
      artifact_ref: artifactId,
      from_region_id: regionA,
      to_region_id: regionB,
      data_hash: SYNTHETIC_HASH,
    });
    const events = await db.select().from(tables.events);
    expect(events.some((event) => event.eventType === 'data.transfer_requested')).toBe(true);
    expect(events.some((event) => event.eventType === 'data.transfer_completed')).toBe(true);
  });
});
