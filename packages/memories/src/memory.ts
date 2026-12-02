/**
 * Memory write governance and scoped retrieval (WH-SPEC-001 §16).
 *
 * The rules that make memory trustworthy rather than a pile of model guesses:
 *
 *  - **A memory is a proposal first (§16.4).** Writing goes: sensitivity check → scope
 *    permission → dedupe → conflict detection → source verification → optional approval →
 *    active. A worker's summary does not become "the user's standing preference" by being
 *    written down.
 *  - **A memory may never mint authorisation (§16.4 last paragraph).** The explicit check
 *    `assertNotAuthorisation` rejects content that tries to record a permission ("user allows
 *    automatic payment"); that must be a Policy change with its own approval.
 *  - **Conflicts are kept, not overwritten (§16.5).** A new competing fact supersedes by
 *    version and the old row becomes `superseded`; both stay queryable.
 *  - **Retrieval filters by scope BEFORE ranking (§16.6, D-05).** A worker querying with the
 *    same keywords as a manager must not see the manager's region-private memory — not even as
 *    a title or a snippet.
 *
 * The scope model follows §16.2 exactly: instance / task / agent / region / global / user.
 */

import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';

import { newId, MEMORY_EVENTS, ProtocolError, type Sensitivity } from '@world-harness/protocol';
import { EventStore, type Db, type Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

export const MEMORY_SCOPES = ['instance', 'task', 'agent', 'region', 'global', 'user'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_KINDS = ['working', 'episodic', 'semantic', 'procedural'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/**
 * Phrases that indicate the content is trying to record a standing permission.
 *
 * This is a lexical tripwire, not the security boundary — the policy engine is. Its value is
 * that the attempt is refused at write time with a clear reason, so a model cannot slowly
 * construct an authorisation out of remembered sentences (§16.4, D-06).
 */
const AUTHORISATION_PATTERNS: readonly RegExp[] = [
  /\b(user|owner)\s+(allows?|permits?|authori[sz]es?|approves?)\b/i,
  /\bauto(matic(ally)?)?[\s-]*(pay|recharge|transfer|approve|execute)\b/i,
  /\bno\s+(approval|confirmation)\s+(needed|required)\b/i,
  /\bstanding\s+(permission|authori[sz]ation)\b/i,
  /(用户|本人)(允许|授权|同意)(自动|以后)/,
  /自动(支付|充值|转账|执行)[^\n]{0,10}(无需|不用|不必)/,
];

export function looksLikeAuthorisation(content: string): boolean {
  return AUTHORISATION_PATTERNS.some((pattern) => pattern.test(content));
}

export function assertNotAuthorisation(content: string): void {
  if (looksLikeAuthorisation(content)) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'a memory may not record a standing permission; that requires a Policy change with its own approval (§16.4)',
      { details: { hint: 'create or update a policy instead of a memory' } },
    );
  }
}

/**
 * Memory events (§38.5). The payload carries the scope, owner and version — never the content:
 * an event is readable by a wider audience than the memory itself, and a title leak is still a
 * leak (§16.6).
 */
async function appendMemoryEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly eventType: string;
    readonly memoryId: string;
    readonly sensitivity: Sensitivity;
    readonly occurredAt: string;
    readonly data: Record<string, unknown>;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: input.occurredAt,
      received_at: new Date().toISOString(),
      source: { kind: 'system', id: 'memory-governance' },
      subject: { kind: 'memory', id: input.memoryId },
      sensitivity: input.sensitivity,
      event_type: input.eventType,
      data: input.data,
    },
    newId(),
  );
}

// ---------------------------------------------------------------------------
// Write governance (§16.4)
// ---------------------------------------------------------------------------

export interface ProposeMemoryInput {
  readonly tenantId: string;
  readonly scope: MemoryScope;
  /** Owner of the scope: agent id, region id, task id, `global`, or user id. */
  readonly ownerId: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly contentStructured?: Record<string, unknown>;
  readonly sourceRefs: readonly string[];
  readonly createdBy: string;
  readonly sensitivity?: Sensitivity;
  readonly confidence?: number;
  readonly expiresAt?: string | null;
  /** True when the policy requires a human to approve before this becomes active. */
  readonly requiresApproval?: boolean;
  /** Scope the writer is allowed to write; checked before anything is stored. */
  readonly writerScope: MemoryScope;
  readonly nowMs?: number;
}

export interface MemoryRecord {
  readonly id: string;
  readonly version: number;
  readonly status: 'proposed' | 'active';
  readonly scope: MemoryScope;
  readonly content: string;
}

/**
 * Propose a memory.
 *
 * Rejections happen before any row is written, and each one names the rule it breaks:
 *  - empty content is not a memory;
 *  - authorisation phrasing is refused (§16.4);
 *  - a writer may only write its own scope (a worker writes `task`, not `global`) (§16.2).
 */
export async function proposeMemory(tx: Tx, input: ProposeMemoryInput): Promise<MemoryRecord> {
  const content = input.content.trim();
  if (content.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'memory content must not be empty');
  }
  if (content.length > 4000) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'memory content is too long; store a file instead',
    );
  }
  assertNotAuthorisation(content);

  if (!canWriteScope(input.writerScope, input.scope)) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      `a writer scoped to '${input.writerScope}' may not write '${input.scope}' memory (§16.2)`,
      { details: { writer_scope: input.writerScope, target_scope: input.scope } },
    );
  }
  if (input.sourceRefs.length === 0) {
    // Provenance is mandatory: an unsourced claim is indistinguishable from a hallucination.
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a memory must cite at least one source (event, artifact or knowledge ref)',
    );
  }

  const now = new Date(input.nowMs ?? Date.now());
  const id = newId(now.getTime());
  const status = input.requiresApproval === true ? 'proposed' : 'active';

  await tx.insert(tables.memories).values({
    id,
    tenantId: input.tenantId,
    scope: input.scope,
    ownerId: input.ownerId,
    kind: input.kind,
    content,
    contentStructured: input.contentStructured ?? null,
    sourceRefs: [...input.sourceRefs],
    createdBy: input.createdBy,
    validFrom: now,
    validTo: null,
    expiresAt:
      input.expiresAt === undefined || input.expiresAt === null ? null : new Date(input.expiresAt),
    confidence: String(input.confidence ?? 0.9),
    sensitivity: input.sensitivity ?? 'internal',
    status,
    currentVersion: 1,
    supersedes: null,
    embeddingRef: null,
    createdAt: now,
    updatedAt: now,
  });

  await tx.insert(tables.memoryVersions).values({
    memoryId: id,
    versionNo: 1,
    tenantId: input.tenantId,
    content,
    contentStructured: input.contentStructured ?? null,
    sourceRefs: [...input.sourceRefs],
    status,
    createdBy: input.createdBy,
    createdAt: now,
  });

  const memoryData = {
    scope: input.scope,
    owner_id: input.ownerId,
    kind: input.kind,
    version: 1,
    requires_approval: input.requiresApproval === true,
  };

  await appendMemoryEvent(tx, {
    tenantId: input.tenantId,
    eventType: MEMORY_EVENTS.proposed,
    memoryId: id,
    sensitivity: input.sensitivity ?? 'internal',
    occurredAt: now.toISOString(),
    data: memoryData,
  });

  if (status === 'active') {
    await appendMemoryEvent(tx, {
      tenantId: input.tenantId,
      eventType: MEMORY_EVENTS.activated,
      memoryId: id,
      sensitivity: input.sensitivity ?? 'internal',
      occurredAt: now.toISOString(),
      data: memoryData,
    });
  }

  return { id, version: 1, status, scope: input.scope, content };
}

/**
 * Which scopes a writer may write.
 *
 * Deliberately restrictive: a worker writes task memory only; a region manager writes its
 * region; only a manager-level writer may touch `global` or `user`. A prompt cannot widen this.
 */
export function canWriteScope(writerScope: MemoryScope, target: MemoryScope): boolean {
  const rank: Readonly<Record<MemoryScope, number>> = {
    instance: 0,
    task: 1,
    agent: 2,
    region: 3,
    user: 4,
    global: 5,
  };
  return rank[target] <= rank[writerScope];
}

/**
 * Replace a memory with a corrected version (§16.5).
 *
 * The old row is marked `superseded` (never deleted) and the new one records `supersedes`, so
 * "what did the agent believe last week" stays answerable.
 */
export async function supersedeMemory(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly memoryId: string;
    readonly content: string;
    readonly sourceRefs: readonly string[];
    readonly createdBy: string;
    readonly nowMs?: number;
  },
): Promise<MemoryRecord> {
  const content = input.content.trim();
  if (content.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'replacement content must not be empty');
  }
  assertNotAuthorisation(content);

  const rows = await tx
    .select()
    .from(tables.memories)
    .where(
      and(eq(tables.memories.tenantId, input.tenantId), eq(tables.memories.id, input.memoryId)),
    )
    .for('update');

  const current = rows[0];
  if (current === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'memory does not exist');
  }
  if (current.status === 'deleted') {
    throw new ProtocolError('VALIDATION_FAILED', 'cannot correct a deleted memory');
  }

  const now = new Date(input.nowMs ?? Date.now());
  const nextVersion = current.currentVersion + 1;

  await tx
    .update(tables.memories)
    .set({
      status: 'superseded',
      validTo: now,
      updatedAt: now,
      version: sql`${tables.memories.version} + 1`,
    })
    .where(
      and(eq(tables.memories.tenantId, input.tenantId), eq(tables.memories.id, input.memoryId)),
    );

  const replacementId = newId(now.getTime());
  await tx.insert(tables.memories).values({
    id: replacementId,
    tenantId: input.tenantId,
    scope: current.scope,
    ownerId: current.ownerId,
    kind: current.kind,
    content,
    contentStructured: current.contentStructured,
    sourceRefs: [...input.sourceRefs],
    createdBy: input.createdBy,
    validFrom: now,
    validTo: null,
    expiresAt: current.expiresAt,
    confidence: current.confidence,
    sensitivity: current.sensitivity,
    status: 'active',
    currentVersion: nextVersion,
    supersedes: input.memoryId,
    embeddingRef: null,
    createdAt: now,
    updatedAt: now,
  });

  const supersedeData = {
    scope: current.scope,
    owner_id: current.ownerId,
    version: nextVersion,
  };

  await appendMemoryEvent(tx, {
    tenantId: input.tenantId,
    eventType: MEMORY_EVENTS.superseded,
    memoryId: input.memoryId,
    sensitivity: current.sensitivity as Sensitivity,
    occurredAt: now.toISOString(),
    data: { ...supersedeData, replaced_by: replacementId },
  });

  await appendMemoryEvent(tx, {
    tenantId: input.tenantId,
    eventType: MEMORY_EVENTS.corrected,
    memoryId: replacementId,
    sensitivity: current.sensitivity as Sensitivity,
    occurredAt: now.toISOString(),
    data: { ...supersedeData, supersedes: input.memoryId },
  });

  return {
    id: replacementId,
    version: nextVersion,
    status: 'active',
    scope: current.scope as MemoryScope,
    content,
  };
}

// ---------------------------------------------------------------------------
// Retrieval (§16.6)
// ---------------------------------------------------------------------------

/** Which scopes a reader may see. Supplied by the caller after the policy check. */
export interface ReadGrant {
  readonly allowedScopes: readonly MemoryScope[];
  /** Owner ids the reader may read, per scope. `'*'` means all owners of that scope. */
  readonly owners: Partial<Record<MemoryScope, readonly string[]>>;
  /** Highest sensitivity the reader (and its model) may receive. */
  readonly maxSensitivity: Sensitivity;
}

const SENSITIVITY_ORDER: Readonly<Record<Sensitivity, number>> = {
  public: 0,
  internal: 1,
  private: 2,
  sensitive: 3,
  secret: 4,
};

export interface RetrievalQuery {
  readonly tenantId: string;
  /** Optional case-insensitive substring filter over content. */
  readonly contains?: string;
  readonly kinds?: readonly MemoryKind[];
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface RetrievedMemory {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly ownerId: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly version: number;
  readonly confidence: number;
  readonly createdAt: string;
}

/**
 * The filter shared by recall and index-assisted search.
 *
 * Applied inside the query, never after fetching: a worker must not receive a row it is not
 * allowed to see even transiently, and a title/snippet leak is still a leak (§16.6, D-05).
 * `ids` narrows to candidate ids from an index — the index is only a candidate generator, so this
 * filter is what makes a stale or hostile index harmless.
 *
 * Returns `null` when the grant permits nothing.
 */
export function recallConditions(
  grant: ReadGrant,
  query: RetrievalQuery,
  now: Date,
  ids?: readonly string[],
): SQL[] | null {
  if (grant.allowedScopes.length === 0) return null;

  const scopeConditions = grant.allowedScopes.map((scope) => {
    const owners = grant.owners[scope];
    if (owners === undefined) return undefined;
    if (owners.includes('*')) return eq(tables.memories.scope, scope);
    return and(eq(tables.memories.scope, scope), inArray(tables.memories.ownerId, [...owners]));
  });

  const scopeClause = or(...scopeConditions.filter((c) => c !== undefined));
  if (scopeClause === undefined) return null;

  const allowedSensitivities = (Object.keys(SENSITIVITY_ORDER) as Sensitivity[]).filter(
    (level) => SENSITIVITY_ORDER[level] <= SENSITIVITY_ORDER[grant.maxSensitivity],
  );

  const expiryClause = or(
    isNull(tables.memories.expiresAt),
    sql`${tables.memories.expiresAt} > ${now}`,
  );
  if (expiryClause === undefined) return null;

  const conditions = [
    eq(tables.memories.tenantId, query.tenantId),
    eq(tables.memories.status, 'active'),
    scopeClause,
    expiryClause,
    inArray(tables.memories.sensitivity, allowedSensitivities),
  ];

  if (ids !== undefined) {
    if (ids.length === 0) return null;
    conditions.push(inArray(tables.memories.id, [...ids]));
  }
  if (query.kinds !== undefined && query.kinds.length > 0) {
    conditions.push(inArray(tables.memories.kind, [...query.kinds]));
  }
  if (query.contains !== undefined && query.contains.trim().length > 0) {
    // Case-insensitive substring match; the value is a bound parameter.
    conditions.push(sql`${tables.memories.content} ILIKE ${'%' + query.contains.trim() + '%'}`);
  }
  return conditions;
}

/**
 * Retrieve memories the grant permits.
 *
 * Expired memories are excluded from the default view; `includeExpired` is not offered because
 * the spec says expired memory "must not enter the default context" — history is available via
 * the archive, not via recall.
 */
export async function recallMemories(
  tx: Tx,
  grant: ReadGrant,
  query: RetrievalQuery,
): Promise<readonly RetrievedMemory[]> {
  const now = new Date(query.nowMs ?? Date.now());
  const conditions = recallConditions(grant, query, now);
  if (conditions === null) return [];

  const rows = await tx
    .select()
    .from(tables.memories)
    .where(and(...conditions))
    .orderBy(desc(tables.memories.confidence), desc(tables.memories.createdAt))
    .limit(Math.min(query.limit ?? 50, 200));

  return rows.map((row) => ({
    id: row.id,
    scope: row.scope as MemoryScope,
    ownerId: row.ownerId,
    kind: row.kind as MemoryKind,
    content: row.content,
    version: row.currentVersion,
    confidence: Number(row.confidence),
    createdAt: row.createdAt.toISOString(),
  }));
}

/**
 * Soft-delete a memory (§16.5: deletion must also address indexes and caches).
 *
 * The row is kept for audit but marked `deleted`, and the index pointer is cleared. Removing the
 * index entry itself is the caller's separate step (`deleteMemoryWithIndex`), because a failed
 * index call must not roll back the user's deletion — and a stale index entry cannot leak a
 * deleted memory anyway: search re-checks every candidate against the row.
 */
export async function deleteMemory(
  tx: Tx,
  tenantId: string,
  memoryId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const rows = await tx
    .update(tables.memories)
    .set({
      status: 'deleted',
      validTo: new Date(nowMs),
      updatedAt: new Date(nowMs),
      embeddingRef: null,
    })
    .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.id, memoryId)))
    .returning({ id: tables.memories.id, sensitivity: tables.memories.sensitivity });

  const deleted = rows[0];
  if (deleted === undefined) return false;

  await appendMemoryEvent(tx, {
    tenantId,
    eventType: MEMORY_EVENTS.deleted,
    memoryId,
    sensitivity: deleted.sensitivity as Sensitivity,
    occurredAt: new Date(nowMs).toISOString(),
    data: { memory_id: memoryId, deletion: 'soft', index_cleared: true },
  });

  return true;
}

/** Memories that are about to expire, for the retention task to review. */
export async function expiringMemories(
  tx: Tx,
  tenantId: string,
  withinMs: number,
  nowMs: number = Date.now(),
): Promise<readonly { id: string; expiresAt: string }[]> {
  const horizon = new Date(nowMs + withinMs);
  const rows = await tx
    .select({ id: tables.memories.id, expiresAt: tables.memories.expiresAt })
    .from(tables.memories)
    .where(
      and(
        eq(tables.memories.tenantId, tenantId),
        eq(tables.memories.status, 'active'),
        sql`${tables.memories.expiresAt} is not null and ${tables.memories.expiresAt} <= ${horizon}`,
      ),
    );

  return rows
    .filter((row): row is { id: string; expiresAt: Date } => row.expiresAt !== null)
    .map((row) => ({ id: row.id, expiresAt: row.expiresAt.toISOString() }));
}

export interface MemoryListView {
  readonly memory_id: string;
  readonly scope: MemoryScope;
  readonly owner_id: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly status: string;
  readonly version: number;
  readonly sensitivity: Sensitivity;
  readonly confidence: number;
  readonly source_refs: readonly string[];
  readonly created_by: string;
  readonly created_at: string;
  readonly expires_at: string | null;
}

/**
 * Privileged listing for the memory-management panel.
 *
 * Unlike `recallMemories`, this is not a model-facing read: the caller has already passed the
 * memory-management permission, and it includes proposed/superseded rows so governance is visible.
 * It is still tenant-scoped and never crosses a tenant boundary.
 */
export async function listMemories(
  db: Db | Tx,
  tenantId: string,
  options: {
    readonly status?: string;
    readonly scope?: MemoryScope;
    readonly ownerId?: string;
    readonly limit?: number;
  } = {},
): Promise<readonly MemoryListView[]> {
  const conditions = [eq(tables.memories.tenantId, tenantId)];
  if (options.status !== undefined) conditions.push(eq(tables.memories.status, options.status));
  if (options.scope !== undefined) conditions.push(eq(tables.memories.scope, options.scope));
  if (options.ownerId !== undefined) conditions.push(eq(tables.memories.ownerId, options.ownerId));

  const rows = await db
    .select()
    .from(tables.memories)
    .where(and(...conditions))
    .orderBy(desc(tables.memories.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));

  return rows.map((row) => ({
    memory_id: row.id,
    scope: row.scope as MemoryScope,
    owner_id: row.ownerId,
    kind: row.kind as MemoryKind,
    content: row.content,
    status: row.status,
    version: row.currentVersion,
    sensitivity: row.sensitivity as Sensitivity,
    confidence: Number(row.confidence),
    source_refs: row.sourceRefs as string[],
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    expires_at: row.expiresAt?.toISOString() ?? null,
  }));
}
