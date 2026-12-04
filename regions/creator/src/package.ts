/**
 * Region package generation (§22.2, §49.15).
 *
 * The output is a **manifest**, not source code: capabilities mapped to adapters, roles, memory
 * scopes, capacity, the declarative UI, the tests the sandbox will run, the rollout and the exit
 * plan. A new region is therefore added by data plus an adapter module — no branch in the core.
 *
 * Two invariants are baked into the manifest rather than left to the caller:
 *  - `productionSecrets` is always empty: a new region starts with no production credential
 *    (§35.11 gate);
 *  - the digest is the sha256 of the canonical manifest, so a sandbox report names exactly the
 *    thing that was tested.
 */

import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

import { toView, type BlueprintView } from './blueprint.js';
import type { UiSpec } from './ui-spec.js';

export const MANIFEST_FORMAT = 'wh-region-package/1';

export interface CapabilityBinding {
  readonly name: string;
  readonly risk: 'R0' | 'R1' | 'R2' | 'R3' | 'R4';
  /** The adapter that implements it. A capability with no adapter cannot be packaged. */
  readonly adapter: string;
}

export interface RegionPackageManifest {
  readonly format: typeof MANIFEST_FORMAT;
  readonly slug: string;
  readonly title: string;
  readonly kind: string;
  readonly capabilities: readonly CapabilityBinding[];
  readonly adapters: readonly { readonly name: string; readonly source: string }[];
  readonly roles: readonly string[];
  readonly memoryScopes: readonly string[];
  readonly capacity: { readonly workers: number; readonly observers: number };
  readonly ui: UiSpec;
  readonly tests: {
    readonly contract: readonly string[];
    readonly fault: readonly string[];
  };
  readonly rollout: readonly string[];
  readonly exit: { readonly steps: readonly string[]; readonly dataHandling: string };
  /** Always empty for a new region (§35.11). */
  readonly productionSecrets: readonly string[];
}

export interface PackageView {
  readonly package_id: string;
  readonly blueprint_id: string;
  readonly version: string;
  readonly digest: string;
  readonly status: string;
  readonly manifest: RegionPackageManifest;
  readonly created_at: string;
}

/** Risk inferred from the capability name, so the manifest can never under-declare a restart. */
export function riskForCapability(capability: string): CapabilityBinding['risk'] {
  if (/\.(restart|delete|transfer|recharge|deploy)\./.test(capability)) return 'R3';
  if (/\.(write|publish|send)\./.test(capability)) return 'R2';
  if (/\.(read|list|get|search)\./.test(capability)) return 'R0';
  return 'R1';
}

export function buildManifest(
  blueprint: BlueprintView,
  adapters: readonly { readonly name: string; readonly source: string }[],
): RegionPackageManifest {
  const placeholder = adapters.find((adapter) => adapter.source.startsWith('模板占位'));
  if (placeholder !== undefined) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `adapter "${placeholder.name}" is a template placeholder; bind a real Region Bundle adapter before packaging`,
    );
  }
  const available = new Map(adapters.map((adapter) => [adapter.name, adapter]));

  const bindings: CapabilityBinding[] = blueprint.capabilities.map((capability) => {
    // Convention: `news.items.read.v1` is implemented by the adapter named `news`.
    const adapterName = capability.split('.')[0] ?? capability;
    if (!available.has(adapterName)) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `capability "${capability}" has no adapter named "${adapterName}"`,
        { details: { available: adapters.map((adapter) => adapter.name) } },
      );
    }
    return { name: capability, risk: riskForCapability(capability), adapter: adapterName };
  });

  return {
    format: MANIFEST_FORMAT,
    slug: blueprint.slug,
    title: blueprint.title,
    kind: blueprint.region_kind,
    capabilities: bindings,
    adapters: [...adapters],
    roles: [...blueprint.roles],
    memoryScopes: [...blueprint.memory_scopes],
    capacity: { ...blueprint.capacity },
    ui: blueprint.ui_spec,
    tests: {
      contract: bindings.map((binding) => `contract:${binding.name}`),
      fault: bindings.flatMap((binding) => [
        `fault:throw:${binding.name}`,
        `fault:timeout:${binding.name}`,
      ]),
    },
    rollout: [...blueprint.rollout.steps],
    exit: blueprint.exit_plan,
    productionSecrets: [],
  };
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

export function manifestDigest(manifest: RegionPackageManifest): string {
  return `sha256:${createHash('sha256').update(canonicalJson(manifest)).digest('hex')}`;
}

/**
 * Package an approved blueprint.
 *
 * Idempotent on the digest: packaging the same blueprint twice returns the existing package rather
 * than creating a second identical one.
 */
export async function generatePackage(
  tx: Tx,
  input: {
    tenantId: string;
    blueprintId: string;
    adapters: readonly { readonly name: string; readonly source: string }[];
    version?: string;
  },
): Promise<PackageView> {
  const [row] = await tx
    .select()
    .from(tables.regionBlueprints)
    .where(
      and(
        eq(tables.regionBlueprints.id, input.blueprintId),
        eq(tables.regionBlueprints.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such blueprint');
  const blueprint = toView(row);
  if (blueprint.status !== 'approved') {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `blueprint must be approved before packaging (is ${blueprint.status})`,
    );
  }

  const manifest = buildManifest(blueprint, input.adapters);
  const digest = manifestDigest(manifest);

  const existing = await tx
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.tenantId, input.tenantId),
        eq(tables.regionPackages.digest, digest),
      ),
    );

  if (existing[0] !== undefined) {
    await tx
      .update(tables.regionBlueprints)
      .set({ status: 'packaged', updatedAt: new Date() })
      .where(eq(tables.regionBlueprints.id, input.blueprintId));
    return toPackageView(existing[0]);
  }

  const [pkg] = await tx
    .insert(tables.regionPackages)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      blueprintId: input.blueprintId,
      version: input.version ?? `v${blueprint.version}`,
      manifest,
      digest,
      status: 'built',
    })
    .returning();

  if (pkg === undefined) throw new Error('package insert returned no row');

  await tx
    .update(tables.regionBlueprints)
    .set({ status: 'packaged', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, input.blueprintId));

  return toPackageView(pkg);
}

export async function listPackages(db: Db, tenantId: string): Promise<readonly PackageView[]> {
  const rows = await db
    .select()
    .from(tables.regionPackages)
    .where(eq(tables.regionPackages.tenantId, tenantId))
    .orderBy(tables.regionPackages.createdAt);
  return rows.map(toPackageView);
}

export function toPackageView(row: typeof tables.regionPackages.$inferSelect): PackageView {
  return {
    package_id: row.id,
    blueprint_id: row.blueprintId,
    version: row.version,
    digest: row.digest,
    status: row.status,
    manifest: row.manifest as RegionPackageManifest,
    created_at: row.createdAt.toISOString(),
  };
}
