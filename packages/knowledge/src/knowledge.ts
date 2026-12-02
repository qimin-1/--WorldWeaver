/**
 * Knowledge publication and expiry (WH-SPEC-001 §17).
 *
 * Knowledge is the "how should this be done" layer, and it differs from memory in one crucial
 * way: it is meant to be *shared and relied upon*, so its provenance requirements are stricter.
 *
 *  - **No anonymous knowledge (§17.1).** Every item cites at least one source. An unverified
 *    guess is not knowledge; it is a draft at best.
 *  - **Operational SOPs must carry their risk (§17.2).** An item about touching production must
 *    state prerequisites, risk and verification — otherwise a future agent reads only the happy
 *    path.
 *  - **Upgrades invalidate knowledge (§17.3, D-07).** When a provider's major version changes,
 *    related items are marked `needs_review` so an agent stops defaulting to a stale command.
 *    Marking is preferred to silent use, and preferable to deletion: the old text is still
 *    useful evidence of what used to work.
 */

import { and, desc, eq, or, sql } from 'drizzle-orm';

import { newId, KNOWLEDGE_EVENTS, ProtocolError } from '@world-harness/protocol';
import { EventStore, type Db, type Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

export type KnowledgeStatus =
  'draft' | 'in_review' | 'published' | 'needs_review' | 'expired' | 'withdrawn';

export interface DraftKnowledgeInput {
  readonly tenantId: string;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly sourceRefs: readonly string[];
  /** Regions this applies to; empty means "anywhere the reader is authorised". */
  readonly regions?: readonly string[];
  /** Set when the item describes an operation against production systems. */
  readonly operational?: {
    readonly prerequisites: readonly string[];
    readonly risk: 'R1' | 'R2' | 'R3';
    readonly verification: string;
  };
  readonly reviewDueAt?: string | null;
}

export interface KnowledgeRecord {
  readonly id: string;
  readonly slug: string;
  readonly status: KnowledgeStatus;
  readonly version: number;
}

/**
 * Validate an item before it enters the library.
 *
 * The operational-SOP requirement is the interesting one: it is what prevents a future agent
 * from reading a three-line "restart the service" note and executing it without knowing the
 * prerequisite or the rollback.
 */
export function validateKnowledge(input: DraftKnowledgeInput): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.slug)) {
    throw new ProtocolError('VALIDATION_FAILED', 'slug must be lower-kebab-case', {
      details: { slug: input.slug },
    });
  }
  if (input.title.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'title is required');
  }
  if (input.body.trim().length < 20) {
    throw new ProtocolError('VALIDATION_FAILED', 'body is too short to be useful');
  }
  if (input.sourceRefs.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'knowledge must cite at least one source; an unsourced claim is not knowledge (§17.1)',
    );
  }
  if (input.operational !== undefined) {
    if (input.operational.prerequisites.length === 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'an operational SOP must list its prerequisites (§17.2)',
      );
    }
    if (input.operational.verification.trim().length === 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'an operational SOP must say how to verify the result (§17.2)',
      );
    }
  }
}

/**
 * Knowledge lifecycle events (§38.5). Only identifiers, status and a reason are recorded; the
 * body is evidence in the row, and copying it into the event log would widen its audience.
 */
async function appendKnowledgeEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly eventType: string;
    readonly knowledgeId: string;
    readonly slug: string;
    readonly version: number;
    readonly data?: Record<string, unknown>;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date().toISOString(),
      received_at: new Date().toISOString(),
      source: { kind: 'system', id: 'knowledge-library' },
      subject: { kind: 'knowledge', id: input.knowledgeId },
      sensitivity: 'internal',
      event_type: input.eventType,
      data: {
        knowledge_id: input.knowledgeId,
        slug: input.slug,
        version: input.version,
        ...(input.data ?? {}),
      },
    },
    newId(),
  );
}

/** Create a draft. Drafts are not retrievable as knowledge until published. */
export async function draftKnowledge(tx: Tx, input: DraftKnowledgeInput): Promise<KnowledgeRecord> {
  validateKnowledge(input);

  const existing = await tx
    .select({ id: tables.knowledgeItems.id })
    .from(tables.knowledgeItems)
    .where(
      and(
        eq(tables.knowledgeItems.tenantId, input.tenantId),
        eq(tables.knowledgeItems.slug, input.slug),
      ),
    )
    .limit(1);

  if (existing[0] !== undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `knowledge slug '${input.slug}' already exists`, {
      details: { hint: 'create a new version instead of a second item with the same slug' },
    });
  }

  const id = newId();
  await tx.insert(tables.knowledgeItems).values({
    id,
    tenantId: input.tenantId,
    slug: input.slug,
    title: input.title,
    body: input.body,
    sourceRefs: [...input.sourceRefs],
    scope: { regions: input.regions ?? [], operational: input.operational ?? null },
    status: 'draft',
    currentVersion: 1,
    reviewDueAt:
      input.reviewDueAt === undefined || input.reviewDueAt === null
        ? null
        : new Date(input.reviewDueAt),
    staleReason: null,
  });

  await appendKnowledgeEvent(tx, {
    tenantId: input.tenantId,
    eventType: KNOWLEDGE_EVENTS.drafted,
    knowledgeId: id,
    slug: input.slug,
    version: 1,
    data: { sources: input.sourceRefs.length, regions: input.regions ?? [] },
  });

  return { id, slug: input.slug, status: 'draft', version: 1 };
}

/**
 * Publish a draft.
 *
 * Requires a source check to have happened: the caller passes `sourcesChecked: true` only after
 * it has verified the refs resolve. That is a discipline hook — the spec requires the step, and
 * making it an explicit argument means a caller cannot skip it by accident.
 */
export async function publishKnowledge(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly knowledgeId: string;
    readonly sourcesChecked: boolean;
  },
): Promise<KnowledgeRecord> {
  if (!input.sourcesChecked) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'sources must be checked before publishing (§17.2)',
    );
  }

  const rows = await tx
    .select({
      id: tables.knowledgeItems.id,
      slug: tables.knowledgeItems.slug,
      status: tables.knowledgeItems.status,
      version: tables.knowledgeItems.currentVersion,
    })
    .from(tables.knowledgeItems)
    .where(
      and(
        eq(tables.knowledgeItems.tenantId, input.tenantId),
        eq(tables.knowledgeItems.id, input.knowledgeId),
      ),
    )
    .for('update');

  const item = rows[0];
  if (item === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'knowledge item does not exist');
  }
  if (item.status !== 'draft' && item.status !== 'in_review' && item.status !== 'needs_review') {
    throw new ProtocolError('VALIDATION_FAILED', `cannot publish from status ${item.status}`);
  }

  await tx
    .update(tables.knowledgeItems)
    .set({ status: 'published', updatedAt: new Date(), staleReason: null })
    .where(
      and(
        eq(tables.knowledgeItems.tenantId, input.tenantId),
        eq(tables.knowledgeItems.id, input.knowledgeId),
      ),
    );

  await appendKnowledgeEvent(tx, {
    tenantId: input.tenantId,
    eventType: KNOWLEDGE_EVENTS.published,
    knowledgeId: item.id,
    slug: item.slug,
    version: item.version,
  });

  return { id: item.id, slug: item.slug, status: 'published', version: item.version };
}

/**
 * Mark knowledge as needing review (§17.3).
 *
 * Called when a provider version changes or a contract test fails. The item keeps its content and
 * gains a reason, so a reader sees "this may be out of date, here is why" instead of either a
 * silent stale answer or a vanished document.
 */
export async function markNeedsReview(
  tx: Tx,
  tenantId: string,
  knowledgeId: string,
  reason: string,
): Promise<boolean> {
  if (reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a review flag needs a reason');
  }

  const rows = await tx
    .update(tables.knowledgeItems)
    .set({ status: 'needs_review', staleReason: reason, updatedAt: new Date() })
    .where(
      and(eq(tables.knowledgeItems.tenantId, tenantId), eq(tables.knowledgeItems.id, knowledgeId)),
    )
    .returning({
      id: tables.knowledgeItems.id,
      slug: tables.knowledgeItems.slug,
      version: tables.knowledgeItems.currentVersion,
    });

  const item = rows[0];
  if (item === undefined) return false;

  await appendKnowledgeEvent(tx, {
    tenantId,
    eventType: KNOWLEDGE_EVENTS.needsReview,
    knowledgeId: item.id,
    slug: item.slug,
    version: item.version,
    data: { reason },
  });

  return true;
}

/** Withdraw an item from circulation without deleting its text. */
export async function withdrawKnowledge(
  tx: Tx,
  tenantId: string,
  knowledgeId: string,
  reason: string,
): Promise<boolean> {
  const rows = await tx
    .update(tables.knowledgeItems)
    .set({ status: 'withdrawn', staleReason: reason, updatedAt: new Date() })
    .where(
      and(eq(tables.knowledgeItems.tenantId, tenantId), eq(tables.knowledgeItems.id, knowledgeId)),
    )
    .returning({
      id: tables.knowledgeItems.id,
      slug: tables.knowledgeItems.slug,
      version: tables.knowledgeItems.currentVersion,
    });

  const item = rows[0];
  if (item === undefined) return false;

  await appendKnowledgeEvent(tx, {
    tenantId,
    eventType: KNOWLEDGE_EVENTS.withdrawn,
    knowledgeId: item.id,
    slug: item.slug,
    version: item.version,
    data: { reason },
  });

  return true;
}

/**
 * Expire an item whose applicability has ended (§17.3). Expiry keeps the text for audit but
 * removes it from search results, unlike withdrawal which is an operator decision.
 */
export async function expireKnowledge(
  tx: Tx,
  tenantId: string,
  knowledgeId: string,
  reason: string,
): Promise<boolean> {
  if (reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an expiry needs a reason');
  }

  const rows = await tx
    .update(tables.knowledgeItems)
    .set({ status: 'expired', staleReason: reason, updatedAt: new Date() })
    .where(
      and(eq(tables.knowledgeItems.tenantId, tenantId), eq(tables.knowledgeItems.id, knowledgeId)),
    )
    .returning({
      id: tables.knowledgeItems.id,
      slug: tables.knowledgeItems.slug,
      version: tables.knowledgeItems.currentVersion,
    });

  const item = rows[0];
  if (item === undefined) return false;

  await appendKnowledgeEvent(tx, {
    tenantId,
    eventType: KNOWLEDGE_EVENTS.expired,
    knowledgeId: item.id,
    slug: item.slug,
    version: item.version,
    data: { reason },
  });

  return true;
}

/** Items due for review, so the weekly check can surface them (§47.2). */
export async function reviewDue(
  tx: Tx,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<readonly { id: string; slug: string; title: string; dueAt: string | null }[]> {
  const rows = await tx
    .select({
      id: tables.knowledgeItems.id,
      slug: tables.knowledgeItems.slug,
      title: tables.knowledgeItems.title,
      reviewDueAt: tables.knowledgeItems.reviewDueAt,
      status: tables.knowledgeItems.status,
    })
    .from(tables.knowledgeItems)
    .where(eq(tables.knowledgeItems.tenantId, tenantId))
    .orderBy(desc(tables.knowledgeItems.reviewDueAt));

  const now = new Date(nowMs);
  return rows
    .filter(
      (row) =>
        row.status === 'needs_review' || (row.reviewDueAt !== null && row.reviewDueAt <= now),
    )
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      dueAt: row.reviewDueAt?.toISOString() ?? null,
    }));
}

/**
 * Search published knowledge.
 *
 * Only `published` items are returned: a draft or a needs-review item must not become the basis
 * of an action (§17.2). The caller gets the status with each hit so the UI can show it.
 */
export async function searchKnowledge(
  tx: Tx,
  tenantId: string,
  contains: string,
  limit = 20,
): Promise<readonly { id: string; slug: string; title: string; status: KnowledgeStatus }[]> {
  const rows = await tx
    .select({
      id: tables.knowledgeItems.id,
      slug: tables.knowledgeItems.slug,
      title: tables.knowledgeItems.title,
      status: tables.knowledgeItems.status,
    })
    .from(tables.knowledgeItems)
    .where(
      and(
        eq(tables.knowledgeItems.tenantId, tenantId),
        eq(tables.knowledgeItems.status, 'published'),
        // Case-insensitive substring over title and body; the needle is a bound parameter.
        or(
          sql`${tables.knowledgeItems.title} ILIKE ${'%' + contains + '%'}`,
          sql`${tables.knowledgeItems.body} ILIKE ${'%' + contains + '%'}`,
        ),
      ),
    )
    .limit(Math.min(limit, 100));

  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    status: row.status as KnowledgeStatus,
  }));
}

export interface KnowledgeView {
  readonly knowledge_id: string;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly status: KnowledgeStatus;
  readonly version: number;
  readonly source_refs: readonly string[];
  readonly review_due_at: string | null;
  readonly stale_reason: string | null;
  readonly updated_at: string;
}

function toView(row: typeof tables.knowledgeItems.$inferSelect): KnowledgeView {
  return {
    knowledge_id: row.id,
    slug: row.slug,
    title: row.title,
    body: row.body,
    status: row.status as KnowledgeStatus,
    version: row.currentVersion,
    source_refs: row.sourceRefs as string[],
    review_due_at: row.reviewDueAt?.toISOString() ?? null,
    stale_reason: row.staleReason,
    updated_at: row.updatedAt.toISOString(),
  };
}

/** List items regardless of status, for the knowledge-management panel. */
export async function listKnowledge(
  db: Db | Tx,
  tenantId: string,
  options: { readonly status?: KnowledgeStatus; readonly limit?: number } = {},
): Promise<readonly KnowledgeView[]> {
  const conditions = [eq(tables.knowledgeItems.tenantId, tenantId)];
  if (options.status !== undefined)
    conditions.push(eq(tables.knowledgeItems.status, options.status));

  const rows = await db
    .select()
    .from(tables.knowledgeItems)
    .where(and(...conditions))
    .orderBy(desc(tables.knowledgeItems.updatedAt))
    .limit(Math.min(options.limit ?? 100, 500));
  return rows.map(toView);
}

export async function getKnowledge(
  db: Db | Tx,
  tenantId: string,
  knowledgeId: string,
): Promise<KnowledgeView | null> {
  const rows = await db
    .select()
    .from(tables.knowledgeItems)
    .where(
      and(eq(tables.knowledgeItems.tenantId, tenantId), eq(tables.knowledgeItems.id, knowledgeId)),
    )
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}
