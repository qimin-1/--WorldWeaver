/**
 * Device registry (§35.12).
 *
 * Two gates live here:
 *
 *  1. **App health and ADB health are separate.** They are separate columns with separate update
 *     paths, because one channel failing must never be reported as the other. A phone whose ADB
 *     bridge died still has a working app; collapsing them into "device offline" would hide that.
 *  2. **A device is a channel, not a machine.** The Android app and an ADB bridge are two records,
 *     so revoking one leaves the other in place — which is what "independently authorised" means.
 */

import { and, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

export const DEVICE_PLATFORMS = ['android', 'desktop', 'other'] as const;
export const DEVICE_CHANNELS = ['app', 'adb', 'node'] as const;
export const HEALTH_STATES = ['unknown', 'healthy', 'degraded', 'offline'] as const;

export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];
export type DeviceChannel = (typeof DEVICE_CHANNELS)[number];
export type HealthState = (typeof HEALTH_STATES)[number];

export interface DeviceView {
  readonly device_id: string;
  readonly name: string;
  readonly platform: string;
  readonly channel: string;
  readonly status: string;
  readonly app_health: string;
  readonly adb_health: string;
  readonly app_version: string | null;
  readonly last_app_seen_at: string | null;
  readonly last_adb_seen_at: string | null;
  readonly created_at: string;
}

export async function registerDevice(
  tx: Tx,
  input: {
    tenantId: string;
    name: string;
    platform: DevicePlatform;
    channel: DeviceChannel;
    appVersion?: string;
  },
): Promise<DeviceView> {
  if (input.name.trim().length < 2) {
    throw new ProtocolError('VALIDATION_FAILED', 'a device needs a name');
  }

  const [row] = await tx
    .insert(tables.devices)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      name: input.name.trim(),
      platform: input.platform,
      channel: input.channel,
      appVersion: input.appVersion ?? null,
    })
    .onConflictDoNothing({ target: [tables.devices.tenantId, tables.devices.name] })
    .returning();

  if (row === undefined) {
    // Registration is idempotent by name: re-running a pairing flow must not create a twin.
    const [existing] = await tx
      .select()
      .from(tables.devices)
      .where(
        and(
          eq(tables.devices.tenantId, input.tenantId),
          eq(tables.devices.name, input.name.trim()),
        ),
      );
    if (existing === undefined) throw new Error('device registration raced and lost');
    return toView(existing);
  }

  return toView(row);
}

/**
 * Report health for one channel only.
 *
 * The channel decides which column moves; there is no "set device health" function, so a caller
 * cannot accidentally overwrite both.
 */
export async function reportHealth(
  tx: Tx,
  input: {
    tenantId: string;
    deviceId: string;
    channel: 'app' | 'adb';
    state: HealthState;
    nowMs: number;
  },
): Promise<DeviceView> {
  const [row] = await tx
    .select()
    .from(tables.devices)
    .where(and(eq(tables.devices.id, input.deviceId), eq(tables.devices.tenantId, input.tenantId)))
    .for('update');

  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such device');
  if (row.status === 'revoked') {
    throw new ProtocolError('NODE_REVOKED', 'a revoked device cannot report health');
  }

  const patch =
    input.channel === 'app'
      ? { appHealth: input.state, lastAppSeenAt: new Date(input.nowMs) }
      : { adbHealth: input.state, lastAdbSeenAt: new Date(input.nowMs) };

  const [updated] = await tx
    .update(tables.devices)
    .set({ ...patch, updatedAt: new Date(input.nowMs) })
    .where(eq(tables.devices.id, row.id))
    .returning();

  return toView(updated!);
}

export async function revokeDevice(
  tx: Tx,
  input: { tenantId: string; deviceId: string; nowMs: number },
): Promise<DeviceView> {
  const [updated] = await tx
    .update(tables.devices)
    .set({ status: 'revoked', updatedAt: new Date(input.nowMs) })
    .where(and(eq(tables.devices.id, input.deviceId), eq(tables.devices.tenantId, input.tenantId)))
    .returning();

  if (updated === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such device');
  return toView(updated);
}

export async function listDevices(db: Db, tenantId: string): Promise<readonly DeviceView[]> {
  const rows = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.tenantId, tenantId))
    .orderBy(tables.devices.createdAt);
  return rows.map(toView);
}

export async function findDevice(
  db: Db,
  tenantId: string,
  deviceId: string,
): Promise<DeviceView | null> {
  const [row] = await db
    .select()
    .from(tables.devices)
    .where(and(eq(tables.devices.id, deviceId), eq(tables.devices.tenantId, tenantId)));
  return row === undefined ? null : toView(row);
}

export function toView(row: typeof tables.devices.$inferSelect): DeviceView {
  return {
    device_id: row.id,
    name: row.name,
    platform: row.platform,
    channel: row.channel,
    status: row.status,
    app_health: row.appHealth,
    adb_health: row.adbHealth,
    app_version: row.appVersion,
    last_app_seen_at: row.lastAppSeenAt?.toISOString() ?? null,
    last_adb_seen_at: row.lastAdbSeenAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}
