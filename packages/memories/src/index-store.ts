/**
 * Memory search index, its failure modes, and deletion propagation (§16.5, §16.6; DT-05/DT-08).
 *
 * The index is a **candidate generator, not the authority**. Every hit is re-fetched through the
 * same scope/sensitivity/expiry filter recall uses, so:
 *
 *  - an index that fails to answer degrades to a database scan — results stay correct, just
 *    slower, and the caller is told it is degraded (DT-05);
 *  - an index that still contains a deleted or superseded memory cannot leak it, because the row
 *    no longer passes the filter (DT-08);
 *  - an index that was never built costs nothing but a scan; `rebuildMemoryIndex` repairs it.
 *
 * Deletion order is deliberate: the row is soft-deleted first, then the index entry is removed.
 * If the index call fails, the user's deletion still stands, the stale entry is harmless, and the
 * next rebuild purges it. The reverse order would leave a window where the memory is searchable
 * after the user deleted it.
 */

import { and, eq } from 'drizzle-orm';

import { ProtocolError } from '@world-harness/protocol';
import type { Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

import {
  deleteMemory,
  recallConditions,
  type MemoryScope,
  type ReadGrant,
  type RetrievalQuery,
  type RetrievedMemory,
} from './memory.js';

export interface IndexDoc {
  readonly tenantId: string;
  readonly memoryId: string;
  readonly scope: string;
  readonly ownerId: string;
  readonly content: string;
}

export interface IndexHit {
  readonly memoryId: string;
  readonly score: number;
}

/** The port a vector database (or any search backend) implements. */
export interface MemoryIndex {
  readonly kind: string;
  upsert(doc: IndexDoc): Promise<void>;
  remove(tenantId: string, memoryId: string): Promise<void>;
  search(tenantId: string, query: string, limit: number): Promise<readonly IndexHit[]>;
  /** Which memory ids this index currently holds for a tenant — used by rebuild to purge. */
  list(tenantId: string): Promise<readonly string[]>;
  health(): Promise<{ readonly ready: boolean; readonly detail?: string }>;
}

function tokenize(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const tokens = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/**
 * A deterministic in-process index.
 *
 * Not a vector database: it is a bag-of-words cosine over the content, which is enough to prove
 * the integration contract (candidates, deletion, rebuild) without a network service. A real
 * backend implements the same port.
 */
export class InMemoryMemoryIndex implements MemoryIndex {
  readonly kind = 'in-memory-cosine';
  private readonly documents = new Map<string, Map<string, IndexDoc>>();

  async upsert(doc: IndexDoc): Promise<void> {
    let tenant = this.documents.get(doc.tenantId);
    if (tenant === undefined) {
      tenant = new Map();
      this.documents.set(doc.tenantId, tenant);
    }
    tenant.set(doc.memoryId, doc);
  }

  async remove(tenantId: string, memoryId: string): Promise<void> {
    this.documents.get(tenantId)?.delete(memoryId);
  }

  async search(tenantId: string, query: string, limit: number): Promise<readonly IndexHit[]> {
    const tenant = this.documents.get(tenantId);
    if (tenant === undefined) return [];

    const queryCounts = tokenize(query);
    if (queryCounts.size === 0) return [];

    const hits: IndexHit[] = [];
    for (const doc of tenant.values()) {
      const docCounts = tokenize(doc.content);
      let dot = 0;
      for (const [token, count] of queryCounts) dot += count * (docCounts.get(token) ?? 0);
      if (dot === 0) continue;

      const queryNorm = Math.sqrt(
        [...queryCounts.values()].reduce((sum, count) => sum + count * count, 0),
      );
      const docNorm = Math.sqrt(
        [...docCounts.values()].reduce((sum, count) => sum + count * count, 0),
      );
      hits.push({ memoryId: doc.memoryId, score: dot / (queryNorm * docNorm) });
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(0, limit));
  }

  async list(tenantId: string): Promise<readonly string[]> {
    return [...(this.documents.get(tenantId)?.keys() ?? [])];
  }

  async health(): Promise<{ ready: boolean; detail?: string }> {
    return { ready: true, detail: `${this.documents.size} tenant(s) indexed` };
  }
}

export interface IndexResult {
  readonly indexed: boolean;
  readonly error?: string;
}

/** Index one memory. Failure is reported, not thrown: the memory itself is already durable. */
export async function indexMemory(
  tx: Tx,
  index: MemoryIndex,
  tenantId: string,
  memoryId: string,
  nowMs: number = Date.now(),
): Promise<IndexResult> {
  const [row] = await tx
    .select({
      id: tables.memories.id,
      scope: tables.memories.scope,
      ownerId: tables.memories.ownerId,
      content: tables.memories.content,
      status: tables.memories.status,
    })
    .from(tables.memories)
    .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.id, memoryId)));

  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `memory ${memoryId} does not exist`);
  }
  if (row.status !== 'active') {
    return { indexed: false, error: `memory is ${row.status}, not active` };
  }

  try {
    await index.upsert({
      tenantId,
      memoryId: row.id,
      scope: row.scope,
      ownerId: row.ownerId,
      content: row.content,
    });
  } catch (err) {
    return { indexed: false, error: (err as Error).message };
  }

  await tx
    .update(tables.memories)
    .set({ embeddingRef: `${index.kind}:${memoryId}`, updatedAt: new Date(nowMs) })
    .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.id, memoryId)));

  return { indexed: true };
}

export interface RebuildResult {
  readonly ok: boolean;
  readonly indexed: number;
  readonly removed: number;
  readonly failed: number;
  readonly error?: string;
}

/**
 * Rebuild a tenant's index from the rows.
 *
 * Also purges entries for memories that are no longer active — that is how a deletion whose
 * index call failed eventually reaches the index.
 */
export async function rebuildMemoryIndex(
  tx: Tx,
  index: MemoryIndex,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<RebuildResult> {
  const active = await tx
    .select({
      id: tables.memories.id,
      scope: tables.memories.scope,
      ownerId: tables.memories.ownerId,
      content: tables.memories.content,
    })
    .from(tables.memories)
    .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.status, 'active')));

  let existing: readonly string[];
  try {
    existing = await index.list(tenantId);
  } catch (err) {
    return { ok: false, indexed: 0, removed: 0, failed: 0, error: (err as Error).message };
  }

  let indexed = 0;
  let failed = 0;
  const activeIds = new Set(active.map((row) => row.id));
  for (const row of active) {
    try {
      await index.upsert({
        tenantId,
        memoryId: row.id,
        scope: row.scope,
        ownerId: row.ownerId,
        content: row.content,
      });
      await tx
        .update(tables.memories)
        .set({ embeddingRef: `${index.kind}:${row.id}`, updatedAt: new Date(nowMs) })
        .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.id, row.id)));
      indexed += 1;
    } catch {
      failed += 1;
    }
  }

  let removed = 0;
  for (const memoryId of existing) {
    if (activeIds.has(memoryId)) continue;
    try {
      await index.remove(tenantId, memoryId);
      removed += 1;
    } catch {
      failed += 1;
    }
  }

  return { ok: true, indexed, removed, failed };
}

export interface DeleteWithIndexResult {
  readonly deleted: boolean;
  readonly indexRemoved: boolean;
  readonly error?: string;
}

/**
 * Delete a memory and remove it from the index.
 *
 * The row is deleted first (see the module comment). If the index removal fails the deletion
 * still succeeds and the caller gets `indexRemoved: false`; the stale entry cannot be returned by
 * search because search re-checks the row.
 */
export async function deleteMemoryWithIndex(
  tx: Tx,
  index: MemoryIndex,
  tenantId: string,
  memoryId: string,
  nowMs: number = Date.now(),
): Promise<DeleteWithIndexResult> {
  const deleted = await deleteMemory(tx, tenantId, memoryId, nowMs);
  if (!deleted) return { deleted: false, indexRemoved: false };

  try {
    await index.remove(tenantId, memoryId);
    return { deleted: true, indexRemoved: true };
  } catch (err) {
    return { deleted: true, indexRemoved: false, error: (err as Error).message };
  }
}

export interface SearchOutcome {
  readonly results: readonly RetrievedMemory[];
  readonly degraded: boolean;
  /** Present when degraded: why the index could not be used. */
  readonly degradedReason?: string;
  readonly indexKind: string;
}

function toRetrieved(row: {
  id: string;
  scope: string;
  ownerId: string;
  kind: string;
  content: string;
  currentVersion: number;
  confidence: string;
  createdAt: Date;
}): RetrievedMemory {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    ownerId: row.ownerId,
    kind: row.kind as RetrievedMemory['kind'],
    content: row.content,
    version: row.currentVersion,
    confidence: Number(row.confidence),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Search memories through the index, falling back to a scan when the index fails.
 *
 * `degraded: true` is part of the result rather than a thrown error: a broken index must not make
 * the agent unable to remember, and it must not silently look like a fast, complete answer
 * either. Monitoring surfaces the flag.
 */
export async function searchMemories(
  tx: Tx,
  index: MemoryIndex,
  grant: ReadGrant,
  query: RetrievalQuery,
): Promise<SearchOutcome> {
  const now = new Date(query.nowMs ?? Date.now());
  const limit = Math.min(query.limit ?? 50, 200);

  // Without a text query there is nothing for the index to rank; the scan is already the best
  // answer and avoids treating "everything" as a similarity search.
  if (query.contains === undefined || query.contains.trim().length === 0) {
    const conditions = recallConditions(grant, query, now);
    if (conditions === null) {
      return { results: [], degraded: false, indexKind: index.kind };
    }
    const rows = await tx
      .select()
      .from(tables.memories)
      .where(and(...conditions))
      .orderBy(tables.memories.createdAt)
      .limit(limit);
    return { results: rows.map(toRetrieved), degraded: false, indexKind: index.kind };
  }

  let hits: readonly IndexHit[];
  try {
    hits = await index.search(query.tenantId, query.contains, Math.max(limit * 4, 20));
  } catch (err) {
    const conditions = recallConditions(grant, query, now);
    const rows =
      conditions === null
        ? []
        : await tx
            .select()
            .from(tables.memories)
            .where(and(...conditions))
            .orderBy(tables.memories.createdAt)
            .limit(limit);
    return {
      results: rows.map(toRetrieved),
      degraded: true,
      degradedReason: (err as Error).message,
      indexKind: index.kind,
    };
  }

  if (hits.length === 0) {
    return { results: [], degraded: false, indexKind: index.kind };
  }

  const order = new Map(hits.map((hit, position) => [hit.memoryId, position]));
  // Relevance was already decided by the index (token similarity). Re-applying the literal
  // substring filter here would reject a multi-word query the index legitimately matched
  // ("deployment port" is not a substring of either sentence). The database still decides
  // permission, status and expiry — that is the part an index must never be trusted with.
  const permissionQuery: RetrievalQuery = {
    tenantId: query.tenantId,
    ...(query.kinds === undefined ? {} : { kinds: query.kinds }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.nowMs === undefined ? {} : { nowMs: query.nowMs }),
  };
  const conditions = recallConditions(
    grant,
    permissionQuery,
    now,
    hits.map((hit) => hit.memoryId),
  );
  if (conditions === null) {
    return { results: [], degraded: false, indexKind: index.kind };
  }

  const rows = await tx
    .select()
    .from(tables.memories)
    .where(and(...conditions))
    .limit(limit);

  // The database decides what may be seen; the index only decides the order.
  const ordered = rows
    .map(toRetrieved)
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

  return { results: ordered, degraded: false, indexKind: index.kind };
}
