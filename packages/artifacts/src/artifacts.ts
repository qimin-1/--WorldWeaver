/**
 * Artifact storage (WH-SPEC-001 §15.3, §51.4).
 *
 * Three properties the spec requires, and how they are enforced here:
 *
 *  - **Content addressing.** The storage key is the sha256 of the content, so the same bytes
 *    stored twice occupy one object and an integrity check is a re-hash. The metadata row keeps
 *    the hash too, so a missing or swapped file is detectable.
 *  - **Dedupe never crosses a permission boundary (§15.3).** Two tenants producing identical
 *    bytes get separate metadata rows even though the blob is shared: the *reference* is
 *    per-tenant, and a download is authorised against the metadata row, not the blob.
 *  - **No public URLs (§15.3).** Downloads go through a short-lived token that this module
 *    verifies; the storage path is never exposed to a client.
 *
 * The storage provider is an interface with a filesystem implementation for development. An S3
 * adapter can implement the same port without touching this logic (§28.2 replaceable boundary).
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { and, desc, eq, isNull, lt } from 'drizzle-orm';

import { newId, ProtocolError, type Sensitivity } from '@world-harness/protocol';
import { EventStore, type Db, type Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

/** A blob store. Implementations must be idempotent for the same key. */
export interface BlobStore {
  /** Write bytes under `key`. Overwriting identical bytes is a no-op. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Read bytes; throws ARTIFACT_MISSING when absent. */
  get(key: string): Promise<Uint8Array>;
  /** Whether the object exists. */
  has(key: string): Promise<boolean>;
  /** Delete bytes for a key. Missing keys are already deleted. */
  delete(key: string): Promise<void>;
  /** Human-readable provider name for the metadata row. */
  readonly provider: string;
}

/** Filesystem provider for development. Keys are hashes, so path traversal is not possible. */
export class FilesystemBlobStore implements BlobStore {
  readonly provider = 'local';

  constructor(private readonly root: string) {}

  private pathFor(key: string): string {
    // The key is produced by `sha256Hex`, which is hex-only; this assertion documents the
    // invariant so a future caller cannot pass a path-like key.
    if (!/^[0-9a-f]{64}$/.test(key)) {
      throw new ProtocolError('VALIDATION_FAILED', 'artifact key must be a sha256 hex digest');
    }
    return join(this.root, key.slice(0, 2), key);
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathFor(key);
    if (await this.has(key)) return;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async get(key: string): Promise<Uint8Array> {
    try {
      return new Uint8Array(await readFile(this.pathFor(key)));
    } catch {
      throw new ProtocolError('ARTIFACT_MISSING', 'artifact content is not in storage', {
        details: { key },
      });
    }
  }

  async has(key: string): Promise<boolean> {
    try {
      await stat(this.pathFor(key));
      return true;
    } catch {
      return false;
    }
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface StoreArtifactInput {
  readonly tenantId: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly createdBy: string;
  readonly sourceTaskId?: string | null;
  readonly sensitivity?: Sensitivity;
  readonly retentionPolicy?: string;
  readonly expiresAt?: string | null;
}

export interface ArtifactRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly storageKey: string;
}

/**
 * Store an artifact: write the blob, then record its metadata.
 *
 * Order matters. Writing the blob first means a crash leaves an orphan blob (harmless, garbage
 * collected later) rather than a metadata row pointing at nothing (a broken download).
 */
export async function storeArtifact(
  tx: Tx,
  store: BlobStore,
  input: StoreArtifactInput,
): Promise<ArtifactRecord> {
  if (input.bytes.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'refusing to store an empty artifact');
  }
  if (input.mediaType.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'mediaType is required');
  }

  const hash = sha256Hex(input.bytes);
  await store.put(hash, input.bytes);

  const id = newId();
  await tx.insert(tables.artifacts).values({
    id,
    tenantId: input.tenantId,
    mediaType: input.mediaType,
    sizeBytes: input.bytes.length,
    contentHash: hash,
    encryption: null,
    storageProvider: store.provider,
    storageKey: hash,
    createdBy: input.createdBy,
    sourceTaskId: input.sourceTaskId ?? null,
    retentionPolicy: input.retentionPolicy ?? 'default',
    sensitivity: input.sensitivity ?? 'internal',
    expiresAt:
      input.expiresAt === undefined || input.expiresAt === null ? null : new Date(input.expiresAt),
  });

  return {
    id,
    tenantId: input.tenantId,
    contentHash: hash,
    sizeBytes: input.bytes.length,
    mediaType: input.mediaType,
    storageKey: hash,
  };
}

/**
 * Read an artifact back and verify its integrity.
 *
 * The hash is recomputed on read. A mismatch means storage corruption or tampering, which must
 * be reported rather than returned as if it were the original content.
 */
export async function readArtifact(
  tx: Tx,
  store: BlobStore,
  tenantId: string,
  artifactId: string,
): Promise<{ bytes: Uint8Array; mediaType: string; contentHash: string }> {
  const rows = await tx
    .select()
    .from(tables.artifacts)
    .where(
      // Tenant scoping is part of the query, not a post-filter: a cross-tenant id must be
      // indistinguishable from a missing one.
      and(eq(tables.artifacts.tenantId, tenantId), eq(tables.artifacts.id, artifactId)),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined || row.deletedAt !== null) {
    throw new ProtocolError('ARTIFACT_MISSING', 'artifact does not exist', {
      details: { artifact_id: artifactId },
    });
  }

  const bytes = await store.get(row.storageKey);
  const actual = sha256Hex(bytes);
  if (actual !== row.contentHash) {
    throw new ProtocolError('ARTIFACT_MISSING', 'artifact content failed its integrity check', {
      details: { artifact_id: artifactId, expected: row.contentHash, actual },
      safeToExpose: false,
    });
  }

  return { bytes, mediaType: row.mediaType, contentHash: row.contentHash };
}

// ---------------------------------------------------------------------------
// Download tokens (§15.3 "短期授权 URL 或受控代理")
// ---------------------------------------------------------------------------

export interface DownloadGrant {
  readonly token: string;
  readonly artifactId: string;
  readonly tenantId: string;
  readonly expiresAt: string;
}

/** In-memory grant table. A restart invalidates outstanding grants — acceptable, and safer. */
const grants = new Map<string, DownloadGrant>();

/**
 * Issue a short-lived download token.
 *
 * Deliberately NOT a signed URL: the storage path never leaves the server, so a leaked token
 * grants exactly one artifact for a short window and nothing else.
 */
export function issueDownloadGrant(
  tenantId: string,
  artifactId: string,
  ttlSeconds = 300,
  nowMs: number = Date.now(),
): DownloadGrant {
  const token = randomBytes(24).toString('base64url');
  const grant: DownloadGrant = {
    token,
    artifactId,
    tenantId,
    expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
  };
  grants.set(token, grant);
  return grant;
}

/** Redeem a token, returning the artifact it grants. */
export async function redeemDownloadGrant(
  tx: Tx,
  store: BlobStore,
  token: string,
  nowMs: number = Date.now(),
): Promise<{ bytes: Uint8Array; mediaType: string }> {
  const grant = grants.get(token);
  if (grant === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'download token is not valid');
  }
  if (new Date(grant.expiresAt).getTime() <= nowMs) {
    grants.delete(token);
    throw new ProtocolError('VALIDATION_FAILED', 'download token has expired');
  }

  const artifact = await readArtifact(tx, store, grant.tenantId, grant.artifactId);
  return { bytes: artifact.bytes, mediaType: artifact.mediaType };
}

/** Revoke a token (e.g. the user cancelled). Idempotent. */
export function revokeDownloadGrant(token: string): void {
  grants.delete(token);
}

/**
 * Revoke every outstanding token for one artifact.
 *
 * Used when the user withdraws access or the artifact is deleted: revoking tokens one by one
 * would leave whichever token the caller forgot about alive.
 */
export function revokeDownloadGrantsForArtifact(tenantId: string, artifactId: string): number {
  let revoked = 0;
  for (const [token, grant] of grants) {
    if (grant.tenantId === tenantId && grant.artifactId === artifactId) {
      grants.delete(token);
      revoked += 1;
    }
  }
  return revoked;
}

/** Test hook: forget every outstanding grant. */
export function resetDownloadGrants(): void {
  grants.clear();
}

export interface ArtifactView {
  readonly artifact_id: string;
  readonly media_type: string;
  readonly size_bytes: number;
  readonly content_hash: string;
  readonly storage_provider: string;
  readonly sensitivity: Sensitivity;
  readonly retention_policy: string;
  readonly source_task_id: string | null;
  readonly created_by: string;
  readonly created_at: string;
  readonly expires_at: string | null;
}

function toView(row: typeof tables.artifacts.$inferSelect): ArtifactView {
  return {
    artifact_id: row.id,
    media_type: row.mediaType,
    size_bytes: Number(row.sizeBytes),
    content_hash: row.contentHash,
    storage_provider: row.storageProvider,
    sensitivity: row.sensitivity as Sensitivity,
    retention_policy: row.retentionPolicy,
    source_task_id: row.sourceTaskId,
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    expires_at: row.expiresAt?.toISOString() ?? null,
  };
}

export async function listArtifacts(
  db: Db | Tx,
  tenantId: string,
  options: { readonly taskId?: string; readonly limit?: number } = {},
): Promise<readonly ArtifactView[]> {
  const conditions = [eq(tables.artifacts.tenantId, tenantId), isNull(tables.artifacts.deletedAt)];
  if (options.taskId !== undefined)
    conditions.push(eq(tables.artifacts.sourceTaskId, options.taskId));

  const rows = await db
    .select()
    .from(tables.artifacts)
    .where(and(...conditions))
    .orderBy(desc(tables.artifacts.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));
  return rows.map(toView);
}

export async function getArtifact(
  db: Db | Tx,
  tenantId: string,
  artifactId: string,
): Promise<ArtifactView | null> {
  const rows = await db
    .select()
    .from(tables.artifacts)
    .where(and(eq(tables.artifacts.tenantId, tenantId), eq(tables.artifacts.id, artifactId)))
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

export interface RetentionSweepResult {
  readonly expired: number;
  readonly bytes_deleted: number;
  readonly shared_bytes_retained: number;
  readonly legal_holds: number;
}

/**
 * Apply explicit artifact expiry (§15.4, §51.5).
 *
 * Content hashes may be shared by several metadata rows. Bytes are removed
 * only when no live row references them; deleting one tenant's expired row
 * must never break another tenant's download.
 */
export async function sweepExpiredArtifacts(
  tx: Tx,
  store: BlobStore,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<RetentionSweepResult> {
  const now = new Date(nowMs);
  const expired = await tx
    .select()
    .from(tables.artifacts)
    .where(
      and(
        eq(tables.artifacts.tenantId, tenantId),
        isNull(tables.artifacts.deletedAt),
        lt(tables.artifacts.expiresAt, now),
      ),
    )
    .for('update');
  const result = {
    expired: expired.length,
    bytes_deleted: 0,
    shared_bytes_retained: 0,
    legal_holds: 0,
  };
  const storeEvents = new EventStore(tx);

  for (const artifact of expired) {
    if (artifact.legalHold) {
      result.legal_holds += 1;
      continue;
    }
    const liveReferences = await tx
      .select({ id: tables.artifacts.id })
      .from(tables.artifacts)
      .where(
        and(
          eq(tables.artifacts.storageKey, artifact.storageKey),
          isNull(tables.artifacts.deletedAt),
        ),
      );
    const shared = liveReferences.some((reference) => reference.id !== artifact.id);
    if (!shared) {
      await store.delete(artifact.storageKey);
      result.bytes_deleted += 1;
    } else {
      result.shared_bytes_retained += 1;
    }
    revokeDownloadGrantsForArtifact(tenantId, artifact.id);
    await tx
      .update(tables.artifacts)
      .set({ deletedAt: now })
      .where(eq(tables.artifacts.id, artifact.id));
    const occurredAt = now.toISOString();
    await storeEvents.append(
      {
        tenant_id: tenantId,
        event_type: 'artifact.deleted',
        occurred_at: occurredAt,
        received_at: occurredAt,
        source: { kind: 'system', id: 'retention-worker' },
        subject: { kind: 'artifact', id: artifact.id },
        sensitivity: artifact.sensitivity as Sensitivity,
        data: {
          content_hash: artifact.contentHash,
          bytes_deleted: !shared,
          shared_bytes_retained: shared,
          retention_policy: artifact.retentionPolicy,
        },
      },
      newId(nowMs),
    );
  }
  return result;
}
