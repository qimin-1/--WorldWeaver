import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';
import type { DiscoverySource } from './project-search.js';

export interface DiscoveryQueryInput {
  readonly tenantId: string;
  readonly name: string;
  readonly goal: string;
  readonly topics?: readonly string[];
  readonly techStack?: readonly string[];
  readonly deployment?: string;
  readonly resourceLimit?: string;
  readonly licensePreference?: readonly string[];
  readonly exclusions?: readonly string[];
  readonly sources?: readonly DiscoverySource[];
}

export interface DiscoveryQueryView {
  readonly query_id: string;
  readonly name: string;
  readonly goal: string;
  readonly topics: readonly string[];
  readonly tech_stack: readonly string[];
  readonly deployment: string;
  readonly resource_limit: string;
  readonly license_preference: readonly string[];
  readonly exclusions: readonly string[];
  readonly sources: readonly DiscoverySource[];
  readonly requirement_version: string;
  readonly created_at: string;
}

export async function saveDiscoveryQuery(
  tx: Tx,
  input: DiscoveryQueryInput,
): Promise<DiscoveryQueryView> {
  if (input.name.trim().length < 2 || input.goal.trim().length < 10) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a discovery query needs a name and a concrete goal',
    );
  }
  const sources = input.sources ?? ['github', 'gitee', 'npm'];
  const allowedSources: readonly DiscoverySource[] = ['github', 'gitee', 'npm'];
  if (
    sources.length === 0 ||
    new Set(sources).size !== sources.length ||
    sources.some((source) => !allowedSources.includes(source))
  ) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'sources may contain unique github, gitee or npm values',
    );
  }
  for (const [field, values] of Object.entries({
    topics: input.topics ?? [],
    techStack: input.techStack ?? [],
    licensePreference: input.licensePreference ?? [],
    exclusions: input.exclusions ?? [],
  })) {
    if (
      values.length > 30 ||
      values.some((value) => value.trim().length === 0 || value.length > 100)
    ) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `${field} must contain at most 30 non-empty values of 100 characters`,
      );
    }
  }
  if (input.name.length > 80 || input.goal.length > 4000) {
    throw new ProtocolError('VALIDATION_FAILED', 'query name or goal exceeds its length bound');
  }
  const id = newId();
  const [row] = await tx
    .insert(tables.discoveryQueries)
    .values({
      id,
      tenantId: input.tenantId,
      name: input.name.trim(),
      goal: input.goal.trim(),
      topics: [...(input.topics ?? [])],
      techStack: [...(input.techStack ?? [])],
      deployment: input.deployment ?? 'server',
      resourceLimit: input.resourceLimit ?? 'lightweight',
      licensePreference: [...(input.licensePreference ?? [])],
      exclusions: [...(input.exclusions ?? [])],
      sources: [...sources],
    })
    .returning();
  if (row === undefined) throw new Error('discovery query insert returned no row');
  return toView(row);
}

export async function listDiscoveryQueries(
  db: Db,
  tenantId: string,
): Promise<readonly DiscoveryQueryView[]> {
  const rows = await db
    .select()
    .from(tables.discoveryQueries)
    .where(eq(tables.discoveryQueries.tenantId, tenantId))
    .orderBy(desc(tables.discoveryQueries.createdAt));
  return rows.map(toView);
}

export async function getDiscoveryQuery(
  db: Db | Tx,
  tenantId: string,
  queryId: string,
): Promise<DiscoveryQueryView> {
  const [row] = await db
    .select()
    .from(tables.discoveryQueries)
    .where(
      and(eq(tables.discoveryQueries.id, queryId), eq(tables.discoveryQueries.tenantId, tenantId)),
    )
    .limit(1);
  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such discovery query');
  return toView(row);
}

function toView(row: typeof tables.discoveryQueries.$inferSelect): DiscoveryQueryView {
  return {
    query_id: row.id,
    name: row.name,
    goal: row.goal,
    topics: strings(row.topics),
    tech_stack: strings(row.techStack),
    deployment: row.deployment,
    resource_limit: row.resourceLimit,
    license_preference: strings(row.licensePreference),
    exclusions: strings(row.exclusions),
    sources: strings(row.sources).filter((source): source is DiscoverySource =>
      ['github', 'gitee', 'npm'].includes(source),
    ),
    requirement_version: `query-v1:${row.id}`,
    created_at: row.createdAt.toISOString(),
  };
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}
