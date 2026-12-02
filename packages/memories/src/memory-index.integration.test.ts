/**
 * Memory index failure, rebuild, and deletion propagation (§16.5, §16.6; DT-05/DT-08).
 *
 * The claims under test:
 *
 *  - a failing index degrades search to a scan and says so, instead of failing or lying;
 *  - every index hit is re-checked against the row, so a stale entry for a deleted or
 *    out-of-scope memory cannot leak it;
 *  - deleting a memory removes the row from view and the entry from the index, and a failed
 *    index removal does not undo the deletion or make the memory findable again;
 *  - a rebuild repairs a partial or stale index, including purging entries for deleted rows.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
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
  InMemoryMemoryIndex,
  deleteMemoryWithIndex,
  indexMemory,
  rebuildMemoryIndex,
  searchMemories,
  type IndexDoc,
  type IndexHit,
  type MemoryIndex,
} from './index-store.js';
import { deleteMemory, proposeMemory, type ReadGrant, type MemoryRecord } from './memory.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

/** An index that wraps a healthy one and fails the method under test. */
class BrokenIndex implements MemoryIndex {
  readonly kind: string;
  constructor(
    private readonly inner: MemoryIndex,
    private readonly broken: 'search' | 'upsert' | 'remove' | 'list',
  ) {
    this.kind = `${inner.kind}-broken-${broken}`;
  }
  async upsert(doc: IndexDoc): Promise<void> {
    if (this.broken === 'upsert') throw new Error('index write failed');
    return this.inner.upsert(doc);
  }
  async remove(tenantId: string, memoryId: string): Promise<void> {
    if (this.broken === 'remove') throw new Error('index delete failed');
    return this.inner.remove(tenantId, memoryId);
  }
  async search(tenantId: string, query: string, limit: number): Promise<readonly IndexHit[]> {
    if (this.broken === 'search') throw new Error('index unavailable');
    return this.inner.search(tenantId, query, limit);
  }
  async list(tenantId: string): Promise<readonly string[]> {
    if (this.broken === 'list') throw new Error('index listing failed');
    return this.inner.list(tenantId);
  }
  health(): Promise<{ ready: boolean; detail?: string }> {
    return Promise.resolve({ ready: false, detail: `broken on ${this.broken}` });
  }
}

const grant: ReadGrant = {
  allowedScopes: ['task'],
  owners: { task: ['task-1'] },
  maxSensitivity: 'internal',
};

describe.skipIf(!hasTestDatabase)('memory search index (DT-05, DT-08)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let index: InMemoryMemoryIndex;
  let first: MemoryRecord;
  let second: MemoryRecord;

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
    index = new InMemoryMemoryIndex();

    first = await withTransaction(pool, async (_tx, client) =>
      proposeMemory(createTx(client), {
        tenantId,
        scope: 'task',
        ownerId: 'task-1',
        kind: 'episodic',
        content: 'the deployment failed because the port was already in use',
        sourceRefs: ['event:1'],
        createdBy: 'agent-1',
        writerScope: 'task',
      }),
    );
    second = await withTransaction(pool, async (_tx, client) =>
      proposeMemory(createTx(client), {
        tenantId,
        scope: 'task',
        ownerId: 'task-1',
        kind: 'semantic',
        content: 'the staging database listens on port 5433',
        sourceRefs: ['event:2'],
        createdBy: 'agent-1',
        writerScope: 'task',
      }),
    );
  });

  async function indexAll(target: MemoryIndex = index): Promise<void> {
    for (const memory of [first, second]) {
      await withTransaction(pool, async (_tx, client) =>
        indexMemory(createTx(client), target, tenantId, memory.id),
      );
    }
  }

  async function search(contains: string, target: MemoryIndex = index, readGrant = grant) {
    return withTransaction(pool, async (_tx, client) =>
      searchMemories(createTx(client), target, readGrant, { tenantId, contains }),
    );
  }

  it('ranks through the index and returns the memory that matches', async () => {
    await indexAll();

    const outcome = await search('deployment port');
    expect(outcome.degraded).toBe(false);
    expect(outcome.results.map((memory) => memory.id)).toContain(first.id);
    expect(outcome.results[0]!.id).toBe(first.id);
  });

  it('falls back to a scan and reports degraded when the index fails (DT-05)', async () => {
    const broken = new BrokenIndex(index, 'search');

    const outcome = await search('deployment', broken);

    expect(outcome.degraded).toBe(true);
    expect(outcome.degradedReason).toMatch(/index unavailable/);
    // The content is still found — raw memories are safe by omission from the index.
    expect(outcome.results.map((memory) => memory.id)).toEqual([first.id]);
  });

  it('reports a failed index write without losing the memory, then repairs it on rebuild', async () => {
    const broken = new BrokenIndex(index, 'upsert');
    const result = await withTransaction(pool, async (_tx, client) =>
      indexMemory(createTx(client), broken, tenantId, first.id),
    );
    expect(result.indexed).toBe(false);
    expect(result.error).toMatch(/index write failed/);

    const [row] = await db
      .select({ embeddingRef: tables.memories.embeddingRef })
      .from(tables.memories)
      .where(eq(tables.memories.id, first.id));
    expect(row!.embeddingRef).toBeNull();

    const rebuilt = await withTransaction(pool, async (_tx, client) =>
      rebuildMemoryIndex(createTx(client), index, tenantId),
    );
    expect(rebuilt).toMatchObject({ ok: true, indexed: 2, removed: 0, failed: 0 });

    // A search that needs the index now works without degradation.
    const outcome = await search('deployment');
    expect(outcome.degraded).toBe(false);
    expect(outcome.results[0]!.id).toBe(first.id);
  });

  it('never returns a memory the grant does not allow, even if the index holds it', async () => {
    await index.upsert({
      tenantId,
      memoryId: 'region-memory',
      scope: 'region',
      ownerId: 'region-1',
      content: 'private regional secret about the deployment',
    });
    await indexAll();

    const outcome = await search('deployment');
    expect(outcome.results.map((memory) => memory.id)).not.toContain('region-memory');
  });

  it('cannot leak a deleted memory through a stale index entry (DT-08)', async () => {
    await indexAll();

    // Delete the row directly, leaving the index untouched: the worst case for a stale index.
    await db
      .update(tables.memories)
      .set({ status: 'deleted' })
      .where(eq(tables.memories.id, first.id));

    const outcome = await search('deployment port');
    expect(outcome.results.map((memory) => memory.id)).not.toContain(first.id);
  });

  it('deletes from the row and the index, and clears the index pointer', async () => {
    await indexAll();

    const result = await withTransaction(pool, async (_tx, client) =>
      deleteMemoryWithIndex(createTx(client), index, tenantId, first.id),
    );
    expect(result).toEqual({ deleted: true, indexRemoved: true });

    const outcome = await search('deployment');
    expect(outcome.results).toHaveLength(0);

    const [row] = await db
      .select({ status: tables.memories.status, embeddingRef: tables.memories.embeddingRef })
      .from(tables.memories)
      .where(eq(tables.memories.id, first.id));
    expect(row!.status).toBe('deleted');
    expect(row!.embeddingRef).toBeNull();
    expect(await index.list(tenantId)).not.toContain(first.id);
  });

  it('keeps the deletion when the index removal fails, and stays unsearchable', async () => {
    await indexAll();
    const broken = new BrokenIndex(index, 'remove');

    const result = await withTransaction(pool, async (_tx, client) =>
      deleteMemoryWithIndex(createTx(client), broken, tenantId, first.id),
    );
    expect(result.deleted).toBe(true);
    expect(result.indexRemoved).toBe(false);

    // The index still holds the id, but search re-checks the row, so it cannot come back.
    expect(await index.list(tenantId)).toContain(first.id);
    const outcome = await search('deployment');
    expect(outcome.results).toHaveLength(0);
  });

  it('a rebuild purges index entries for deleted memories', async () => {
    await indexAll();
    await withTransaction(pool, async (_tx, client) =>
      deleteMemory(createTx(client), tenantId, first.id),
    );

    const rebuilt = await withTransaction(pool, async (_tx, client) =>
      rebuildMemoryIndex(createTx(client), index, tenantId),
    );
    expect(rebuilt).toMatchObject({ ok: true, indexed: 1, removed: 1, failed: 0 });
    expect(await index.list(tenantId)).toEqual([second.id]);
  });

  it('reports a rebuild that cannot enumerate the index instead of pretending', async () => {
    const broken = new BrokenIndex(index, 'list');
    const rebuilt = await withTransaction(pool, async (_tx, client) =>
      rebuildMemoryIndex(createTx(client), broken, tenantId),
    );
    expect(rebuilt.ok).toBe(false);
    expect(rebuilt.error).toMatch(/listing failed/);
  });

  it('deleting twice is idempotent and reports the second attempt', async () => {
    const firstDelete = await withTransaction(pool, async (_tx, client) =>
      deleteMemoryWithIndex(createTx(client), index, tenantId, first.id),
    );
    expect(firstDelete.deleted).toBe(true);

    const secondDelete = await withTransaction(pool, async (_tx, client) =>
      deleteMemoryWithIndex(createTx(client), index, tenantId, first.id),
    );
    // The row still exists (soft delete), so the update matches again; what matters is that the
    // memory stays invisible and no error is raised.
    expect(secondDelete.deleted).toBe(true);
    const remaining = await db
      .select({ id: tables.memories.id })
      .from(tables.memories)
      .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.status, 'deleted')));
    expect(remaining.map((row) => row.id)).toContain(first.id);
  });
});
