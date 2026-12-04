/**
 * Activation (§22.2): tested → canary → active → retired.
 *
 * Each step re-checks the previous proof rather than trusting the status word alone:
 *
 *  - canary requires a *passed* sandbox run for the exact package digest;
 *  - activation requires the blueprint to be in canary and the same passed run;
 *  - retirement requires an exit plan with data handling.
 *
 * The check on the digest matters: a package can be re-generated between the sandbox run and
 * activation, and activating a different artifact than the one that was tested is how an untested
 * region reaches production.
 */

import { and, desc, eq, inArray } from 'drizzle-orm';

import { registerCapability, type CapabilityDefinition } from '@world-harness/capabilities';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';
import { ProtocolError, newId } from '@world-harness/protocol';

import { toView, type BlueprintView } from './blueprint.js';

async function loadBlueprint(tx: Tx, tenantId: string, blueprintId: string) {
  const [row] = await tx
    .select()
    .from(tables.regionBlueprints)
    .where(
      and(
        eq(tables.regionBlueprints.id, blueprintId),
        eq(tables.regionBlueprints.tenantId, tenantId),
      ),
    )
    .for('update');
  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such blueprint');
  return row;
}

async function assertSandboxPassed(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<string> {
  const packages = await tx
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.tenantId, input.tenantId),
        eq(tables.regionPackages.blueprintId, input.blueprintId),
        eq(tables.regionPackages.status, 'sandboxed'),
      ),
    )
    .orderBy(desc(tables.regionPackages.createdAt));

  const pkg = packages[0];
  if (pkg === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'no sandboxed package for this blueprint');
  }

  const [run] = await tx
    .select()
    .from(tables.sandboxRuns)
    .where(
      and(
        eq(tables.sandboxRuns.tenantId, input.tenantId),
        eq(tables.sandboxRuns.packageId, pkg.id),
        eq(tables.sandboxRuns.status, 'passed'),
      ),
    )
    .orderBy(desc(tables.sandboxRuns.createdAt))
    .limit(1);

  if (run === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'the package has no passed sandbox run');
  }

  return pkg.digest;
}

export interface PromotionResult {
  readonly blueprint: BlueprintView;
  readonly digest: string;
  readonly region_id: string | null;
}

export async function promoteToCanary(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<PromotionResult> {
  const digest = await assertSandboxPassed(tx, input);
  const row = await loadBlueprint(tx, input.tenantId, input.blueprintId);
  if (row.status !== 'tested') {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint is ${row.status}, not tested`);
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: 'canary', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  return { blueprint: toView(updated!), digest, region_id: null };
}

function capabilityFor(name: string, risk: CapabilityDefinition['risk']): CapabilityDefinition {
  return {
    name,
    version: 1,
    description: `Capability declared by the activated region package: ${name}`,
    input_schema_ref: `schema:${name}:input:1`,
    output_schema_ref: `schema:${name}:output:1`,
    read_only: risk === 'R0',
    side_effects: risk !== 'R0',
    risk,
    approval: risk === 'R0' || risk === 'R1' ? 'none' : risk === 'R2' ? 'policy' : 'human_required',
    lease_mode: risk === 'R0' ? 'shared' : 'resource_exclusive',
    ...(risk === 'R0' ? {} : { resource_key_template: 'region:{region_id}:target:{target}' }),
    async: risk !== 'R0',
    cancel_supported: true,
    supports_result_query: true,
    unknown_result_policy: 'reconcile_before_retry',
    timeout_seconds: 120,
    max_sensitivity: risk === 'R0' ? 'public' : 'internal',
  };
}

export async function activate(
  tx: Tx,
  input: { tenantId: string; blueprintId: string; requestedBy?: string },
): Promise<PromotionResult> {
  const digest = await assertSandboxPassed(tx, input);
  const row = await loadBlueprint(tx, input.tenantId, input.blueprintId);
  if (row.status !== 'canary') {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint is ${row.status}, not in canary`);
  }
  const [pkg] = await tx
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.tenantId, input.tenantId),
        eq(tables.regionPackages.blueprintId, input.blueprintId),
        eq(tables.regionPackages.digest, digest),
      ),
    )
    .limit(1);
  if (pkg === undefined) throw new ProtocolError('VALIDATION_FAILED', 'tested package is missing');
  const manifest = pkg.manifest as {
    capabilities: { name: string; risk: CapabilityDefinition['risk'] }[];
    adapters: { name: string; source: string }[];
  };

  const [existing] = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.slug, row.slug)))
    .for('update')
    .limit(1);
  const regionId = existing?.id ?? newId();
  if (existing !== undefined) {
    const versions = await tx
      .select({ bundle: tables.regionVersions.bundle })
      .from(tables.regionVersions)
      .where(
        and(
          eq(tables.regionVersions.tenantId, input.tenantId),
          eq(tables.regionVersions.regionId, regionId),
        ),
      );
    const ownedByThisBlueprint = versions.some((version) => {
      const bundle = version.bundle as { blueprint_id?: unknown } | null;
      return bundle?.blueprint_id === input.blueprintId;
    });
    if (!ownedByThisBlueprint) {
      throw new ProtocolError('VALIDATION_FAILED', 'an unrelated region already uses this slug');
    }
  }

  if (existing === undefined) {
    await tx.insert(tables.regions).values({
      id: regionId,
      tenantId: input.tenantId,
      slug: row.slug,
      displayName: row.title,
      kind: row.regionKind === 'device' ? 'device' : 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: row.blueprintVersion,
      health: 'degraded',
    });
  } else {
    await tx
      .update(tables.regions)
      .set({
        displayName: row.title,
        desiredState: 'active',
        actualState: 'active',
        currentVersion: row.blueprintVersion,
        health: 'degraded',
        updatedAt: new Date(),
      })
      .where(eq(tables.regions.id, regionId));
  }

  await tx.insert(tables.regionVersions).values({
    tenantId: input.tenantId,
    regionId,
    versionNo: row.blueprintVersion,
    bundle: {
      blueprint_id: input.blueprintId,
      package_id: pkg.id,
      digest,
      manifest: pkg.manifest,
      production_secrets: [],
    },
    createdAt: new Date(),
  });
  await tx.insert(tables.regionDeployments).values({
    id: newId(),
    tenantId: input.tenantId,
    regionId,
    regionVersion: row.blueprintVersion,
    nodeId: null,
    runtimeKind: 'simulation',
    status: 'degraded',
    capacity: row.capacity,
    startedAt: new Date(),
  });

  for (const adapter of manifest.adapters) {
    const providerSlug = `${row.slug}-${adapter.name}`;
    const [provider] = await tx
      .insert(tables.providers)
      .values({
        id: newId(),
        tenantId: input.tenantId,
        slug: providerSlug,
        regionId,
        displayName: adapter.name,
        version: pkg.version,
        health: 'unknown',
        artifactDigest: digest,
        provenance: { source: adapter.source },
        enabled: true,
      })
      .onConflictDoUpdate({
        target: [tables.providers.tenantId, tables.providers.slug],
        set: { regionId, artifactDigest: digest, enabled: true, updatedAt: new Date() },
      })
      .returning();
    for (const binding of manifest.capabilities.filter((item) =>
      item.name.startsWith(`${adapter.name}.`),
    )) {
      const capability = await registerCapability(
        tx,
        input.tenantId,
        capabilityFor(binding.name, binding.risk),
      );
      await tx
        .insert(tables.providerCapabilities)
        .values({
          providerId: provider!.id,
          capabilityId: capability.capability_id,
          tenantId: input.tenantId,
          contractStatus: 'passing',
          enabled: true,
        })
        .onConflictDoUpdate({
          target: [
            tables.providerCapabilities.providerId,
            tables.providerCapabilities.capabilityId,
          ],
          set: { contractStatus: 'passing', enabled: true },
        });
    }
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: 'active', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  const store = new EventStore(tx);
  const now = new Date().toISOString();
  if (existing === undefined) {
    await store.append(
      {
        tenant_id: input.tenantId,
        event_type: 'region.proposed',
        occurred_at: now,
        received_at: now,
        source: { kind: 'user', id: input.requestedBy ?? 'system:creator' },
        subject: { kind: 'region', id: regionId },
        region_id: regionId,
        data: { blueprint_id: input.blueprintId, digest },
        principal_id: input.requestedBy ?? 'system:creator',
      },
      newId(),
    );
  }
  await store.append(
    {
      tenant_id: input.tenantId,
      event_type: 'region.active',
      occurred_at: now,
      received_at: now,
      source: { kind: 'user', id: input.requestedBy ?? 'system:creator' },
      subject: { kind: 'region', id: regionId },
      region_id: regionId,
      data: { blueprint_id: input.blueprintId, digest, version: row.blueprintVersion },
      principal_id: input.requestedBy ?? 'system:creator',
    },
    newId(),
  );

  return { blueprint: toView(updated!), digest, region_id: regionId };
}

/** Retire a region: the exit plan must say how tasks stop and where data goes (§22.2). */
export async function retire(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<BlueprintView> {
  const row = await loadBlueprint(tx, input.tenantId, input.blueprintId);
  if (row.status !== 'active') {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint is ${row.status}, not active`);
  }
  const exit = row.exitPlan as { steps?: unknown; dataHandling?: unknown };
  if (!Array.isArray(exit.steps) || exit.steps.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an active region needs an exit plan to retire');
  }
  if (typeof exit.dataHandling !== 'string' || exit.dataHandling.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'the exit plan must say what happens to the data');
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: 'retired', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  const [region] = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.slug, row.slug)))
    .for('update')
    .limit(1);
  if (region !== undefined) {
    await tx
      .update(tables.presenceSessions)
      .set({ status: 'revoked', revocationReason: 'region retired', closedAt: new Date() })
      .where(
        and(
          eq(tables.presenceSessions.tenantId, input.tenantId),
          eq(tables.presenceSessions.regionId, region.id),
          inArray(tables.presenceSessions.status, ['active', 'suspended']),
        ),
      );
    await tx
      .update(tables.regionDeployments)
      .set({ status: 'stopped', stoppedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(tables.regionDeployments.tenantId, input.tenantId),
          eq(tables.regionDeployments.regionId, region.id),
        ),
      );
    await tx
      .update(tables.providers)
      .set({ enabled: false, updatedAt: new Date() })
      .where(
        and(
          eq(tables.providers.tenantId, input.tenantId),
          eq(tables.providers.regionId, region.id),
        ),
      );
    await tx
      .update(tables.regions)
      .set({
        desiredState: 'retired',
        actualState: 'retired',
        health: 'unknown',
        updatedAt: new Date(),
      })
      .where(eq(tables.regions.id, region.id));
    const now = new Date().toISOString();
    await new EventStore(tx).append(
      {
        tenant_id: input.tenantId,
        event_type: 'region.retired',
        occurred_at: now,
        received_at: now,
        source: { kind: 'system', id: 'region-creator' },
        subject: { kind: 'region', id: region.id },
        region_id: region.id,
        data: { blueprint_id: input.blueprintId, history_retained: true },
      },
      newId(),
    );
  }

  return toView(updated!);
}

/** Everything the creator panel needs about one blueprint's progress. */
export async function blueprintProgress(
  db: Db,
  tenantId: string,
  blueprintId: string,
): Promise<{
  readonly packages: number;
  readonly latest_digest: string | null;
  readonly latest_sandbox: string | null;
}> {
  const packages = await db
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.tenantId, tenantId),
        eq(tables.regionPackages.blueprintId, blueprintId),
      ),
    )
    .orderBy(desc(tables.regionPackages.createdAt));

  const pkg = packages[0];
  if (pkg === undefined) return { packages: 0, latest_digest: null, latest_sandbox: null };

  const [run] = await db
    .select()
    .from(tables.sandboxRuns)
    .where(and(eq(tables.sandboxRuns.tenantId, tenantId), eq(tables.sandboxRuns.packageId, pkg.id)))
    .orderBy(desc(tables.sandboxRuns.createdAt))
    .limit(1);

  return {
    packages: packages.length,
    latest_digest: pkg.digest,
    latest_sandbox: run?.status ?? null,
  };
}
