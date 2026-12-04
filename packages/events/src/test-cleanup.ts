/**
 * Test data cleanup (WH-SPEC-001 §31.3).
 *
 * Two operations, used at different scopes:
 *
 *  - {@link cleanTenant} removes one tenant's rows. Called between tests so parallel test files
 *    never touch each other's fixtures.
 *  - {@link resetAllTables} removes everything. Called ONCE before the whole suite (global
 *    setup) so rows left by earlier runs — whose tenant ids are long gone — cannot influence a
 *    new run. Without it, an assertion that scans a table sees history from a previous run.
 *
 * Both are expressed with Drizzle's typed builder: the table is a compile-time token and any
 * filter value is a bound parameter, so no SQL text is assembled here.
 */

import { eq } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import type { Db } from './db.js';
import * as t from './schema.js';

/** A table this suite owns; every one of them carries `tenant_id` except `tenants`. */
type TenantScopedTable = PgTable & { tenantId: PgColumn };

/** Delete one tenant's rows from one table, or every row when `tenantId` is undefined. */
async function cleanTable(
  db: Db,
  table: TenantScopedTable,
  tenantId: string | undefined,
): Promise<void> {
  if (tenantId === undefined) {
    await db.delete(table);
    return;
  }
  await db.delete(table).where(eq(table.tenantId, tenantId));
}

/** Every tenant-scoped table this suite may write. Order is irrelevant: no foreign keys. */
const TENANT_TABLES: readonly TenantScopedTable[] = [
  t.consumedEvents,
  t.consumerOffsets,
  t.projections,
  t.projectionCheckpoints,
  t.worldLayouts,
  t.outbox,
  t.events,
  t.aggregateStreams,
  t.fencingCounters,
  t.usageLedger,
  t.modelRequests,
  t.agentInstances,
  t.agentDefinitionVersions,
  t.agentDefinitions,
  t.tasks,
  t.taskAttempts,
  t.taskDependencies,
  t.taskInbox,
  t.approvals,
  t.toolOperations,
  t.toolLeases,
  t.exclusiveLeaseClaims,
  t.presenceSessions,
  t.regionMigrations,
  t.regionDeployments,
  t.regionVersions,
  t.regions,
  t.nodeHeartbeats,
  t.nodeCapabilities,
  t.nodes,
  t.providerCapabilities,
  t.providers,
  t.capabilities,
  t.observations,
  t.digitalTwins,
  t.actionCandidates,
  t.artifacts,
  t.memoryVersions,
  t.memories,
  t.knowledgeItems,
  t.verifications,
  t.secretGrants,
  t.secretsMetadata,
  t.notifications,
  t.userInterventions,
  t.globalControls,
  t.auditAlerts,
  t.policyDecisions,
  t.policies,
  t.modelProfiles,
  t.modelProviders,
  t.authSessions,
  t.principals,
  t.users,
  // Stage 9 information regions.
  t.newsDigests,
  t.newsItems,
  t.newsSources,
  t.dataTransfers,
  t.dataDeletionRequests,
  t.discoverySearchRuns,
  t.discoveryCandidates,
  t.discoveryQueries,
  t.replicaReports,
  t.replicaSpecs,
  t.projectProposals,
  t.feedback,
  t.optimizationProposals,
  // Stage 10 region creation.
  t.sandboxRuns,
  t.regionPackages,
  t.regionBlueprints,
  // Stage 11 devices.
  t.deviceAuthorisations,
  t.devices,
];

/** Remove every row belonging to one tenant. Safe to run in parallel for distinct tenants. */
export async function cleanTenant(db: Db, tenantId: string): Promise<void> {
  for (const table of TENANT_TABLES) {
    await cleanTable(db, table, tenantId);
  }
  // `tenants` keys on `id` rather than `tenant_id`.
  await db.delete(t.tenants).where(eq(t.tenants.id, tenantId));
}

/**
 * Remove every row from every table this suite owns.
 *
 * Run once before the whole test session: it clears rows left by earlier runs, whose tenant ids
 * no longer exist and therefore could never be matched by {@link cleanTenant}.
 */
export async function resetAllTables(db: Db): Promise<void> {
  for (const table of TENANT_TABLES) {
    await cleanTable(db, table, undefined);
  }
  await db.delete(t.tenants);
}
