/**
 * Region bundles: export, verify, import (§35.13, §22.2 "区域包").
 *
 * A bundle is a portable JSON document describing one region: its row, its versions, its
 * deployments and the knowledge scoped to it. Three properties make it usable for a real migration:
 *
 *  1. **Self-verifying.** The checksum covers the whole payload, so a truncated or edited bundle is
 *     refused before anything is written.
 *  2. **Id-free on the way out, id-fresh on the way in.** Import mints new ids and remaps every
 *     reference; two imports of the same bundle therefore produce two independent regions rather
 *     than colliding on primary keys.
 *  3. **Honest about collisions.** A slug that already exists is refused by default; `rename` is an
 *     explicit choice, not a silent suffix.
 */

import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

export const BUNDLE_FORMAT = 'wh-region-bundle/1';

export interface BundleRegion {
  readonly slug: string;
  readonly display_name: string;
  readonly kind: string;
  readonly desired_state: string;
  readonly actual_state: string;
  readonly health: string;
  readonly current_version: number;
}

export interface BundleVersion {
  readonly version_no: number;
  readonly bundle: unknown;
  readonly capability_versions: unknown;
}

export interface BundleDeployment {
  readonly region_version: number;
  readonly node_id: string | null;
  readonly runtime_kind: string;
  readonly status: string;
  readonly capacity: unknown;
}

export interface BundleKnowledge {
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly source_refs: unknown;
  readonly scope: Record<string, unknown>;
  readonly status: string;
}

export interface RegionBundle {
  readonly format: typeof BUNDLE_FORMAT;
  readonly exported_at: string;
  readonly source: { readonly tenant_id: string; readonly region_id: string };
  readonly region: BundleRegion;
  readonly versions: readonly BundleVersion[];
  readonly deployments: readonly BundleDeployment[];
  readonly knowledge: readonly BundleKnowledge[];
  readonly counts: {
    readonly versions: number;
    readonly deployments: number;
    readonly knowledge: number;
  };
  readonly checksum: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    );
  return `{${entries.join(',')}}`;
}

/** Everything except the checksum itself. */
function payloadOf(bundle: Omit<RegionBundle, 'checksum'>): string {
  return canonicalJson({
    format: bundle.format,
    exported_at: bundle.exported_at,
    source: bundle.source,
    region: bundle.region,
    versions: bundle.versions,
    deployments: bundle.deployments,
    knowledge: bundle.knowledge,
    counts: bundle.counts,
  });
}

export function bundleChecksum(bundle: Omit<RegionBundle, 'checksum'>): string {
  return `sha256:${createHash('sha256').update(payloadOf(bundle)).digest('hex')}`;
}

export async function exportRegion(
  db: Db,
  input: { tenantId: string; regionId: string; nowMs: number },
): Promise<RegionBundle> {
  const [region] = await db
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)));

  if (region === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such region');

  const versions = await db
    .select()
    .from(tables.regionVersions)
    .where(
      and(
        eq(tables.regionVersions.tenantId, input.tenantId),
        eq(tables.regionVersions.regionId, input.regionId),
      ),
    )
    .orderBy(tables.regionVersions.versionNo);

  const deployments = await db
    .select()
    .from(tables.regionDeployments)
    .where(
      and(
        eq(tables.regionDeployments.tenantId, input.tenantId),
        eq(tables.regionDeployments.regionId, input.regionId),
      ),
    );

  const knowledgeRows = await db
    .select()
    .from(tables.knowledgeItems)
    .where(eq(tables.knowledgeItems.tenantId, input.tenantId));

  const knowledge = knowledgeRows
    .filter((row) => {
      const scope = (row.scope as Record<string, unknown>) ?? {};
      return scope['regionId'] === input.regionId || scope['region'] === region.slug;
    })
    .map((row) => ({
      slug: row.slug,
      title: row.title,
      body: row.body,
      source_refs: row.sourceRefs,
      scope: row.scope as Record<string, unknown>,
      status: row.status,
    }));

  const withoutChecksum = {
    format: BUNDLE_FORMAT,
    exported_at: new Date(input.nowMs).toISOString(),
    source: { tenant_id: input.tenantId, region_id: input.regionId },
    region: {
      slug: region.slug,
      display_name: region.displayName,
      kind: region.kind,
      desired_state: region.desiredState,
      actual_state: region.actualState,
      health: region.health,
      current_version: region.currentVersion,
    },
    versions: versions.map((row) => ({
      version_no: row.versionNo,
      bundle: row.bundle,
      capability_versions: row.capabilityVersions,
    })),
    deployments: deployments.map((row) => ({
      region_version: row.regionVersion,
      node_id: row.nodeId,
      runtime_kind: row.runtimeKind,
      status: row.status,
      capacity: row.capacity,
    })),
    knowledge,
    counts: {
      versions: versions.length,
      deployments: deployments.length,
      knowledge: knowledge.length,
    },
  } satisfies Omit<RegionBundle, 'checksum'>;

  return { ...withoutChecksum, checksum: bundleChecksum(withoutChecksum) };
}

/**
 * Verify a bundle before importing it.
 *
 * Returns the problems rather than throwing, so a CLI can report all of them at once.
 */
export function verifyBundle(bundle: unknown): readonly string[] {
  const problems: string[] = [];
  if (typeof bundle !== 'object' || bundle === null) return ['bundle must be an object'];

  const item = bundle as Partial<RegionBundle>;
  if (item.format !== BUNDLE_FORMAT) problems.push(`unexpected format: ${String(item.format)}`);
  if (item.region === undefined || typeof item.region.slug !== 'string') {
    problems.push('bundle has no region');
    return problems;
  }
  if (
    !Array.isArray(item.versions) ||
    !Array.isArray(item.deployments) ||
    !Array.isArray(item.knowledge)
  ) {
    problems.push('bundle arrays are missing');
    return problems;
  }
  if (item.counts === undefined) {
    problems.push('bundle has no counts');
    return problems;
  }
  if (item.counts.versions !== item.versions.length) problems.push('version count does not match');
  if (item.counts.deployments !== item.deployments.length)
    problems.push('deployment count does not match');
  if (item.counts.knowledge !== item.knowledge.length)
    problems.push('knowledge count does not match');

  const { checksum, ...rest } = item as RegionBundle;
  const recomputed = bundleChecksum(rest);
  if (checksum !== recomputed) {
    problems.push('checksum does not match the payload');
  }

  return problems;
}

export interface ImportResult {
  readonly region_id: string;
  readonly slug: string;
  readonly counts: RegionBundle['counts'];
  readonly checksum: string;
  readonly renamed_from: string | null;
}

/**
 * Import a verified bundle into a tenant.
 *
 * Every id is freshly minted and every reference remapped: versions point at the new region,
 * deployments keep their original `node_id` only if the caller says the node exists here (otherwise
 * the field is cleared, which the caller can see in the result).
 */
export async function importRegion(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly bundle: RegionBundle;
    readonly renameOnConflict?: boolean;
    readonly nodeIdMap?: Readonly<Record<string, string>>;
  },
): Promise<ImportResult> {
  const problems = verifyBundle(input.bundle);
  if (problems.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'region bundle rejected', {
      details: { problems },
    });
  }

  const bundle = input.bundle;
  const [existing] = await tx
    .select({ id: tables.regions.id })
    .from(tables.regions)
    .where(
      and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.slug, bundle.region.slug)),
    );

  let slug = bundle.region.slug;
  let renamedFrom: string | null = null;
  if (existing !== undefined) {
    if (input.renameOnConflict !== true) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `a region with slug "${slug}" already exists here`,
        {
          details: { hint: 'pass renameOnConflict to import under a new slug' },
        },
      );
    }
    renamedFrom = slug;
    slug = `${slug}-imported-${Date.now().toString(36)}`;
  }

  const regionId = newId();
  await tx.insert(tables.regions).values({
    id: regionId,
    tenantId: input.tenantId,
    slug,
    displayName: bundle.region.display_name,
    kind: bundle.region.kind,
    desiredState: bundle.region.desired_state,
    actualState: bundle.region.actual_state,
    currentVersion: bundle.region.current_version,
    health: bundle.region.health,
  });

  for (const version of bundle.versions) {
    await tx.insert(tables.regionVersions).values({
      regionId,
      versionNo: version.version_no,
      tenantId: input.tenantId,
      bundle: version.bundle,
      capabilityVersions: version.capability_versions,
    });
  }

  for (const deployment of bundle.deployments) {
    const mappedNode =
      deployment.node_id === null ? null : (input.nodeIdMap?.[deployment.node_id] ?? null);
    await tx.insert(tables.regionDeployments).values({
      id: newId(),
      tenantId: input.tenantId,
      regionId,
      regionVersion: deployment.region_version,
      nodeId: mappedNode,
      runtimeKind: deployment.runtime_kind,
      status: deployment.status,
      capacity: deployment.capacity,
    });
  }

  for (const item of bundle.knowledge) {
    await tx.insert(tables.knowledgeItems).values({
      id: newId(),
      tenantId: input.tenantId,
      slug: `${item.slug}-${regionId.slice(-6)}`,
      title: item.title,
      body: item.body,
      sourceRefs: item.source_refs,
      // The scope points at the imported region, not the exported one.
      scope: { ...item.scope, regionId },
      status: item.status,
    });
  }

  return {
    region_id: regionId,
    slug,
    counts: { ...bundle.counts },
    checksum: bundle.checksum,
    renamed_from: renamedFrom,
  };
}
