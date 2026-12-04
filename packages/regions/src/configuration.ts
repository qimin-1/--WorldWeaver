/** Optimistic region configuration updates (§39.2, §27.5). */

import { and, desc, eq, sql } from 'drizzle-orm';

import { EventStore, tables, type Tx } from '@world-harness/events';
import { newId, ProtocolError } from '@world-harness/protocol';

export interface RegionConfigurationPatch {
  readonly display_name?: string;
  readonly desired_state?: 'active' | 'paused' | 'draining';
  readonly capacity?: { max_workers?: number; max_observers?: number };
}

export async function updateRegionConfiguration(
  tx: Tx,
  input: {
    tenantId: string;
    regionId: string;
    expectedVersion: number;
    patch: RegionConfigurationPatch;
    actorId: string;
  },
): Promise<{ region_id: string; version: number; current_version: number }> {
  const [region] = await tx
    .select()
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .for('update')
    .limit(1);
  if (region === undefined) throw new ProtocolError('VALIDATION_FAILED', 'region does not exist');
  if (region.version !== input.expectedVersion) {
    throw new ProtocolError('VERSION_CONFLICT', 'region configuration changed since it was read', {
      details: { expected: input.expectedVersion, actual: region.version },
    });
  }
  const patch = input.patch;
  if (patch.display_name !== undefined && patch.display_name.trim().length < 2) {
    throw new ProtocolError('VALIDATION_FAILED', 'display_name is too short');
  }
  const capacity = patch.capacity;
  if (
    capacity !== undefined &&
    Object.values(capacity).some(
      (value) => value !== undefined && (!Number.isInteger(value) || value < 0 || value > 1000),
    )
  ) {
    throw new ProtocolError('VALIDATION_FAILED', 'capacity values must be integers from 0 to 1000');
  }
  if (
    patch.desired_state === undefined &&
    patch.display_name === undefined &&
    capacity === undefined
  ) {
    throw new ProtocolError('VALIDATION_FAILED', 'no supported configuration fields were supplied');
  }

  const [latest] = await tx
    .select()
    .from(tables.regionVersions)
    .where(
      and(
        eq(tables.regionVersions.tenantId, input.tenantId),
        eq(tables.regionVersions.regionId, input.regionId),
      ),
    )
    .orderBy(desc(tables.regionVersions.versionNo))
    .limit(1);
  const nextVersion = Math.max(region.currentVersion, latest?.versionNo ?? 0) + 1;
  const bundle = {
    ...((latest?.bundle as Record<string, unknown> | null) ?? {}),
    capacity: {
      ...((latest?.bundle as { capacity?: Record<string, unknown> } | null)?.capacity ?? {}),
      ...(capacity ?? {}),
    },
    previous_version: latest?.versionNo ?? region.currentVersion,
  };
  await tx.insert(tables.regionVersions).values({
    tenantId: input.tenantId,
    regionId: input.regionId,
    versionNo: nextVersion,
    bundle,
  });
  const [updated] = await tx
    .update(tables.regions)
    .set({
      ...(patch.display_name === undefined ? {} : { displayName: patch.display_name.trim() }),
      ...(patch.desired_state === undefined
        ? {}
        : { desiredState: patch.desired_state, actualState: patch.desired_state }),
      currentVersion: nextVersion,
      version: sql`${tables.regions.version} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tables.regions.tenantId, input.tenantId),
        eq(tables.regions.id, input.regionId),
        eq(tables.regions.version, input.expectedVersion),
      ),
    )
    .returning();
  if (updated === undefined) {
    throw new ProtocolError('VERSION_CONFLICT', 'region configuration changed concurrently');
  }
  const now = new Date().toISOString();
  await new EventStore(tx).append(
    {
      tenant_id: input.tenantId,
      event_type: 'region.version_activated',
      occurred_at: now,
      received_at: now,
      source: { kind: 'user', id: input.actorId },
      subject: { kind: 'region', id: input.regionId },
      region_id: input.regionId,
      data: {
        previous_version: region.currentVersion,
        version: nextVersion,
        changed_fields: Object.keys(patch),
      },
      principal_id: input.actorId,
    },
    newId(),
  );
  return {
    region_id: input.regionId,
    version: updated.version,
    current_version: nextVersion,
  };
}
