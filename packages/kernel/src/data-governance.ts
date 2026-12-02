/**
 * Data governance reads and export (WH-SPEC-001 §51).
 *
 * Three capabilities that are deliberately read-only:
 *
 *  - **inventory**: what exists per data type and per sensitivity level, so a deletion or export
 *    decision is based on counts rather than guesswork;
 *  - **export**: a versioned, manifest-bearing bundle of the objects §51.4 names, with vault
 *    material and authentication state excluded by construction;
 *  - **lineage**: for one object, where it came from (source refs / task / artifact), so a
 *    conclusion can be traced back without copying the whole archive.
 *
 * Deletion is not implemented here. The existing memory soft-delete path is the one destructive
 * operation with a tested audit trail; account-wide deletion needs retention-policy decisions that
 * the operator has not made, so it is recorded as a deviation instead of a half-built button.
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';

export const DATA_EXPORT_FORMAT = 'wh-data-export/1';

export interface SensitivityCounts {
  readonly public: number;
  readonly internal: number;
  readonly private: number;
  readonly sensitive: number;
  readonly secret: number;
}

export interface DataInventory {
  readonly generated_at: string;
  readonly counts: {
    readonly agents: number;
    readonly regions: number;
    readonly tasks: number;
    readonly approvals: number;
    readonly memories: number;
    readonly knowledge: number;
    readonly artifacts: number;
    readonly observations: number;
    readonly events: number;
  };
  readonly by_sensitivity: {
    readonly events: SensitivityCounts;
    readonly artifacts: SensitivityCounts;
    readonly memories: SensitivityCounts;
    readonly observations: SensitivityCounts;
  };
  readonly vault_material_included: false;
}

const EMPTY_SENSITIVITY: SensitivityCounts = {
  public: 0,
  internal: 0,
  private: 0,
  sensitive: 0,
  secret: 0,
};

function addSensitivity(
  base: SensitivityCounts,
  rows: readonly { readonly sensitivity: string; readonly count: string }[],
): SensitivityCounts {
  const result: Record<string, number> = { ...base };
  for (const row of rows) {
    if (row.sensitivity in result) result[row.sensitivity] = Number(row.count);
  }
  return result as unknown as SensitivityCounts;
}

async function sensitivityBreakdown(
  db: Db,
  table:
    | typeof tables.events
    | typeof tables.artifacts
    | typeof tables.memories
    | typeof tables.observations,
  tenantId: string,
): Promise<SensitivityCounts> {
  const rows = await db
    .select({ sensitivity: table.sensitivity, count: sql<string>`count(*)` })
    .from(table)
    .where(eq(table.tenantId, tenantId))
    .groupBy(table.sensitivity);
  return addSensitivity(EMPTY_SENSITIVITY, rows);
}

export async function collectDataInventory(
  db: Db,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<DataInventory> {
  const [
    agents,
    regions,
    tasks,
    approvals,
    memories,
    knowledge,
    artifacts,
    observations,
    events,
    eventSensitivity,
    artifactSensitivity,
    memorySensitivity,
    observationSensitivity,
  ] = await Promise.all([
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.agentDefinitions)
      .where(eq(tables.agentDefinitions.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.regions)
      .where(eq(tables.regions.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.tasks)
      .where(eq(tables.tasks.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.approvals)
      .where(eq(tables.approvals.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.memories)
      .where(eq(tables.memories.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.knowledgeItems)
      .where(eq(tables.knowledgeItems.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.artifacts)
      .where(eq(tables.artifacts.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.observations)
      .where(eq(tables.observations.tenantId, tenantId)),
    db
      .select({ count: sql<string>`count(*)` })
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId)),
    sensitivityBreakdown(db, tables.events, tenantId),
    sensitivityBreakdown(db, tables.artifacts, tenantId),
    sensitivityBreakdown(db, tables.memories, tenantId),
    sensitivityBreakdown(db, tables.observations, tenantId),
  ]);

  return {
    generated_at: new Date(nowMs).toISOString(),
    counts: {
      agents: Number(agents[0]?.count ?? 0),
      regions: Number(regions[0]?.count ?? 0),
      tasks: Number(tasks[0]?.count ?? 0),
      approvals: Number(approvals[0]?.count ?? 0),
      memories: Number(memories[0]?.count ?? 0),
      knowledge: Number(knowledge[0]?.count ?? 0),
      artifacts: Number(artifacts[0]?.count ?? 0),
      observations: Number(observations[0]?.count ?? 0),
      events: Number(events[0]?.count ?? 0),
    },
    by_sensitivity: {
      events: eventSensitivity,
      artifacts: artifactSensitivity,
      memories: memorySensitivity,
      observations: observationSensitivity,
    },
    vault_material_included: false,
  };
}

export interface TenantDataExport {
  readonly format: typeof DATA_EXPORT_FORMAT;
  readonly generated_at: string;
  readonly manifest: {
    readonly counts: DataInventory['counts'];
    readonly truncated: false;
    readonly excludes: readonly string[];
  };
  readonly data: {
    readonly agents: readonly unknown[];
    readonly regions: readonly unknown[];
    readonly tasks: readonly unknown[];
    readonly attempts: readonly unknown[];
    readonly approvals: readonly unknown[];
    readonly memories: readonly unknown[];
    readonly knowledge: readonly unknown[];
    readonly artifacts: readonly unknown[];
  };
}

/**
 * Export the objects §51.4 names. Vault material, auth sessions, node credentials and artifact
 * bytes are excluded by construction; `manifest.excludes` states this so a reader cannot mistake
 * the bundle for a full system image.
 */
export async function exportTenantData(
  db: Db,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<TenantDataExport> {
  const inventory = await collectDataInventory(db, tenantId, nowMs);
  const [agents, regions, tasks, attempts, approvals, memories, knowledge, artifacts] =
    await Promise.all([
      db
        .select()
        .from(tables.agentDefinitions)
        .where(eq(tables.agentDefinitions.tenantId, tenantId)),
      db.select().from(tables.regions).where(eq(tables.regions.tenantId, tenantId)),
      db.select().from(tables.tasks).where(eq(tables.tasks.tenantId, tenantId)),
      db.select().from(tables.taskAttempts).where(eq(tables.taskAttempts.tenantId, tenantId)),
      db
        .select({
          id: tables.approvals.id,
          taskId: tables.approvals.taskId,
          capability: tables.approvals.capabilityName,
          risk: tables.approvals.risk,
          status: tables.approvals.status,
          proposalHash: tables.approvals.proposalHash,
          policyVersion: tables.approvals.policyVersion,
          requestedBy: tables.approvals.requestedBy,
          decidedBy: tables.approvals.decidedBy,
          createdAt: tables.approvals.createdAt,
          expiresAt: tables.approvals.expiresAt,
          consumedAt: tables.approvals.consumedAt,
        })
        .from(tables.approvals)
        .where(eq(tables.approvals.tenantId, tenantId)),
      db.select().from(tables.memories).where(eq(tables.memories.tenantId, tenantId)),
      db.select().from(tables.knowledgeItems).where(eq(tables.knowledgeItems.tenantId, tenantId)),
      db.select().from(tables.artifacts).where(eq(tables.artifacts.tenantId, tenantId)),
    ]);

  return {
    format: DATA_EXPORT_FORMAT,
    generated_at: new Date(nowMs).toISOString(),
    manifest: {
      counts: inventory.counts,
      truncated: false,
      excludes: [
        'vault secret material',
        'authentication sessions and password hashes',
        'node credentials',
        'artifact bytes (metadata only)',
      ],
    },
    data: {
      agents,
      regions,
      tasks,
      attempts,
      approvals,
      memories,
      knowledge,
      artifacts,
    },
  };
}

export interface LineageResult {
  readonly type: string;
  readonly id: string;
  readonly sources: readonly string[];
  readonly detail: Record<string, unknown>;
}

/** Trace one object back to its source references. */
export async function dataLineage(
  db: Db,
  tenantId: string,
  type: string,
  id: string,
): Promise<LineageResult | null> {
  switch (type) {
    case 'memory': {
      const rows = await db
        .select()
        .from(tables.memories)
        .where(and(eq(tables.memories.tenantId, tenantId), eq(tables.memories.id, id)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        type,
        id,
        sources: row.sourceRefs as string[],
        detail: {
          scope: row.scope,
          owner_id: row.ownerId,
          version: row.currentVersion,
          created_by: row.createdBy,
          supersedes: row.supersedes,
        },
      };
    }
    case 'knowledge': {
      const rows = await db
        .select()
        .from(tables.knowledgeItems)
        .where(and(eq(tables.knowledgeItems.tenantId, tenantId), eq(tables.knowledgeItems.id, id)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        type,
        id,
        sources: row.sourceRefs as string[],
        detail: { slug: row.slug, version: row.currentVersion, status: row.status },
      };
    }
    case 'artifact': {
      const rows = await db
        .select()
        .from(tables.artifacts)
        .where(and(eq(tables.artifacts.tenantId, tenantId), eq(tables.artifacts.id, id)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        type,
        id,
        sources: row.sourceTaskId === null ? [] : [`task:${row.sourceTaskId}`],
        detail: { content_hash: row.contentHash, media_type: row.mediaType },
      };
    }
    case 'observation': {
      const rows = await db
        .select()
        .from(tables.observations)
        .where(and(eq(tables.observations.tenantId, tenantId), eq(tables.observations.id, id)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        type,
        id,
        sources: row.rawArtifactRef === null ? [] : [`artifact:${row.rawArtifactRef}`],
        detail: {
          connector_id: row.connectorId,
          subject_type: row.subjectType,
          subject_id: row.subjectId,
          dedup_key: row.dedupKey,
          occurred_at: row.occurredAt.toISOString(),
        },
      };
    }
    case 'task': {
      const rows = await db
        .select()
        .from(tables.tasks)
        .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.id, id)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      const artifacts = await db
        .select({ id: tables.artifacts.id })
        .from(tables.artifacts)
        .where(and(eq(tables.artifacts.tenantId, tenantId), eq(tables.artifacts.sourceTaskId, id)))
        .orderBy(desc(tables.artifacts.createdAt))
        .limit(50);
      return {
        type,
        id,
        sources: artifacts.map((artifact) => `artifact:${artifact.id}`),
        detail: {
          status: row.status,
          parent_task_id: row.parentTaskId,
          attempt_id: row.currentAttemptId,
        },
      };
    }
    default:
      return null;
  }
}
