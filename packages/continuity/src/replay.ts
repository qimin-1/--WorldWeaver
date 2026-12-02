/**
 * Replay must not replay side effects (§44 TK-08, §35.13 disaster recovery).
 *
 * Rebuilding a projection reads the event log; it must never append events, publish outbox rows or
 * call a tool. That sounds obvious until a projection is written to "backfill" something — so this
 * module turns the property into an assertion: take a snapshot of the append-only tables, replay,
 * and require the snapshot to be unchanged.
 *
 * The same idea covers the recovery case in SC-08: after a restore, nothing pending is executed
 * automatically. `assertNoAutomaticReplay` is what the drill calls before an operator reconciles.
 */

import { and, eq, like, sql } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';
import { buildWorldView } from '@world-harness/ui-projection';

export interface ReplaySnapshot {
  readonly events: number;
  readonly toolEvents: number;
  readonly outbox: number;
  readonly published: number;
  readonly latestGlobalSeq: number;
}

export async function snapshotFacts(db: Db, tenantId: string): Promise<ReplaySnapshot> {
  const [eventRow] = await db
    .select({
      total: sql<string>`count(*)`,
      latest: sql<string>`coalesce(max(${tables.events.globalSeq}), 0)`,
    })
    .from(tables.events)
    .where(eq(tables.events.tenantId, tenantId));

  const [toolRow] = await db
    .select({ total: sql<string>`count(*)` })
    .from(tables.events)
    .where(and(eq(tables.events.tenantId, tenantId), like(tables.events.eventType, 'tool.%')));

  const [outboxRow] = await db
    .select({
      total: sql<string>`count(*)`,
      published: sql<string>`count(*) filter (where ${tables.outbox.publishedAt} is not null)`,
    })
    .from(tables.outbox)
    .where(eq(tables.outbox.tenantId, tenantId));

  return {
    events: Number(eventRow?.total ?? 0),
    toolEvents: Number(toolRow?.total ?? 0),
    outbox: Number(outboxRow?.total ?? 0),
    published: Number(outboxRow?.published ?? 0),
    latestGlobalSeq: Number(eventRow?.latest ?? 0),
  };
}

export interface ReplayReport {
  readonly before: ReplaySnapshot;
  readonly after: ReplaySnapshot;
  readonly read_only: boolean;
  readonly differences: readonly string[];
}

/**
 * Replay the projection and prove nothing was written.
 *
 * Run several times on purpose: a projection that mutates on the second pass is the kind of bug a
 * single call hides.
 */
export async function replayProjectionAndAssertReadOnly(
  db: Db,
  input: { tenantId: string; viewerPrincipalId: string; passes?: number },
): Promise<ReplayReport> {
  const before = await snapshotFacts(db, input.tenantId);

  for (let pass = 0; pass < (input.passes ?? 2); pass += 1) {
    await buildWorldView(db, {
      tenantId: input.tenantId,
      viewerPrincipalId: input.viewerPrincipalId,
      maxSensitivity: 'internal',
    });
  }

  const after = await snapshotFacts(db, input.tenantId);
  const differences: string[] = [];
  if (before.events !== after.events) differences.push('replay appended events');
  if (before.toolEvents !== after.toolEvents) differences.push('replay recorded tool activity');
  if (before.outbox !== after.outbox) differences.push('replay inserted outbox rows');
  if (before.published !== after.published) differences.push('replay published rows');
  if (before.latestGlobalSeq !== after.latestGlobalSeq)
    differences.push('replay moved the watermark');

  return { before, after, read_only: differences.length === 0, differences };
}

/**
 * After a restore, nothing pending may be executed automatically.
 *
 * This is the SC-08 check in code: if any task is in a state that implies an unknown external
 * effect, the recovery path must reconcile rather than retry, and `result_unknown` tasks must stay
 * unknown until someone asks the provider.
 */
export async function pendingReconciliation(
  db: Db,
  tenantId: string,
): Promise<readonly { readonly taskId: string; readonly status: string }[]> {
  const rows = await db
    .select({ taskId: tables.tasks.id, status: tables.tasks.status })
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.status, 'result_unknown')));
  return rows;
}
