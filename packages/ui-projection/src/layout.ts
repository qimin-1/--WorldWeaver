/**
 * World layout persistence (WH-SPEC-001 §25.2, §37.8 last line; test vector E-06).
 *
 * Dragging a building is a *layout* change. It must never be confused with:
 *   - an agent moving between regions (a presence-session fact),
 *   - a region migrating between nodes (a migration run),
 *   - a runtime restart (a deployment fact).
 *
 * The table and event are separate from all three, which is what makes E-06 true by construction:
 * saving a layout cannot touch a region row or a task.
 */

import { and, eq, sql } from 'drizzle-orm';

import { assertDocument, type WorldLayoutDocument } from '@world-harness/schemas';
import { CONTROL_EVENTS, newId, ProtocolError } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

export interface SaveLayoutInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly regions: WorldLayoutDocument['regions'];
  readonly viewport?: WorldLayoutDocument['viewport'];
  /** Optimistic concurrency: the version the client last saw. */
  readonly expectedVersion?: number;
  readonly nowMs?: number;
}

function toDocument(row: typeof tables.worldLayouts.$inferSelect): WorldLayoutDocument {
  const viewport = row.viewport as WorldLayoutDocument['viewport'];
  return {
    tenant_id: row.tenantId,
    principal_id: row.principalId,
    layout_version: row.layoutVersion,
    regions: row.regions as WorldLayoutDocument['regions'],
    ...(viewport === undefined ? {} : { viewport }),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** Read the saved layout, or null when this principal has never saved one. */
export async function readLayout(
  db: Db | Tx,
  tenantId: string,
  principalId: string,
): Promise<WorldLayoutDocument | null> {
  const rows = await db
    .select()
    .from(tables.worldLayouts)
    .where(
      and(
        eq(tables.worldLayouts.tenantId, tenantId),
        eq(tables.worldLayouts.principalId, principalId),
      ),
    )
    .limit(1);
  return rows[0] === undefined ? null : toDocument(rows[0]);
}

/**
 * Save a layout for one principal.
 *
 * Positions are cosmetic, so a stale write is not a safety problem — but silently overwriting a
 * newer layout is still wrong, so `expectedVersion` turns a stale save into a conflict the client
 * can resolve by refreshing.
 */
export async function saveLayout(tx: Tx, input: SaveLayoutInput): Promise<WorldLayoutDocument> {
  const nowMs = input.nowMs ?? Date.now();

  const rows = await tx
    .select()
    .from(tables.worldLayouts)
    .where(
      and(
        eq(tables.worldLayouts.tenantId, input.tenantId),
        eq(tables.worldLayouts.principalId, input.principalId),
      ),
    )
    .for('update');

  const current = rows[0];
  if (
    input.expectedVersion !== undefined &&
    current !== undefined &&
    input.expectedVersion !== current.layoutVersion
  ) {
    throw new ProtocolError('IDEMPOTENCY_CONFLICT', 'the layout changed since it was loaded', {
      details: { expected: input.expectedVersion, actual: current.layoutVersion },
    });
  }

  const nextVersion = (current?.layoutVersion ?? 0) + 1;
  const document: WorldLayoutDocument = {
    tenant_id: input.tenantId,
    principal_id: input.principalId,
    layout_version: nextVersion,
    regions: input.regions,
    ...(input.viewport === undefined ? {} : { viewport: input.viewport }),
    updated_at: new Date(nowMs).toISOString(),
  };

  // Validate the document a client will later read, not just the bits we happened to fill in.
  assertDocument('WorldLayout', document);

  if (current === undefined) {
    await tx.insert(tables.worldLayouts).values({
      tenantId: input.tenantId,
      principalId: input.principalId,
      layoutVersion: nextVersion,
      regions: [...input.regions],
      viewport: input.viewport ?? {},
      createdAt: new Date(nowMs),
      updatedAt: new Date(nowMs),
    });
  } else {
    await tx
      .update(tables.worldLayouts)
      .set({
        layoutVersion: nextVersion,
        regions: [...input.regions],
        viewport: input.viewport ?? current.viewport,
        updatedAt: new Date(nowMs),
      })
      .where(
        and(
          eq(tables.worldLayouts.tenantId, input.tenantId),
          eq(tables.worldLayouts.principalId, input.principalId),
        ),
      );
  }

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'user', id: input.principalId },
      subject: { kind: 'world_layout', id: input.principalId },
      principal_id: input.principalId,
      sensitivity: 'internal',
      event_type: CONTROL_EVENTS.layoutChanged,
      data: {
        layout_version: nextVersion,
        region_count: input.regions.length,
        viewport: input.viewport ?? null,
      },
    },
    newId(),
  );

  return document;
}

/** Remove a saved layout, returning the principal to the generated default layout. */
export async function resetLayout(
  tx: Tx,
  tenantId: string,
  principalId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const rows = await tx
    .delete(tables.worldLayouts)
    .where(
      and(
        eq(tables.worldLayouts.tenantId, tenantId),
        eq(tables.worldLayouts.principalId, principalId),
      ),
    )
    .returning({ principalId: tables.worldLayouts.principalId });
  if (rows.length === 0) return false;

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'user', id: principalId },
      subject: { kind: 'world_layout', id: principalId },
      principal_id: principalId,
      sensitivity: 'internal',
      event_type: CONTROL_EVENTS.layoutChanged,
      data: { reset: true, layout_version: 0 },
    },
    newId(),
  );
  return true;
}

/** Count saves, for the daily check "(layout is low risk but should not be silent)". */
export async function layoutCount(tx: Tx, tenantId: string): Promise<number> {
  const [row] = await tx
    .select({ value: sql<string>`count(*)` })
    .from(tables.worldLayouts)
    .where(eq(tables.worldLayouts.tenantId, tenantId));
  return Number(row?.value ?? 0);
}
