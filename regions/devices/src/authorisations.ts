/**
 * Per-source data authorisations (§35.12 gate: 手机各数据源独立授权).
 *
 * Notifications, battery, app list, location and files are separate consents. Granting one must not
 * grant another — that is the whole point of a per-source row — and every collection path asks
 * `assertSourceGranted` before it touches the device.
 *
 * Revocation keeps the row: the audit trail has to say that a consent existed and when it ended,
 * and re-granting is a new decision, not an edit of history.
 */

import { and, eq, isNull } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

export const DEVICE_SOURCES = [
  'notifications',
  'battery',
  'app_list',
  'location',
  'files',
  'clipboard',
] as const;

export type DeviceSource = (typeof DEVICE_SOURCES)[number];

export interface AuthorisationView {
  readonly device_id: string;
  readonly source: string;
  readonly granted: boolean;
  readonly granted_by: string | null;
  readonly granted_at: string | null;
  readonly revoked_at: string | null;
  readonly detail: Record<string, unknown>;
}

export async function grantSource(
  tx: Tx,
  input: {
    tenantId: string;
    deviceId: string;
    source: DeviceSource;
    grantedBy: string;
    detail?: Record<string, unknown>;
    nowMs: number;
  },
): Promise<AuthorisationView> {
  if (!(DEVICE_SOURCES as readonly string[]).includes(input.source)) {
    throw new ProtocolError('VALIDATION_FAILED', `unknown device source "${input.source}"`);
  }

  const [existing] = await tx
    .select()
    .from(tables.deviceAuthorisations)
    .where(
      and(
        eq(tables.deviceAuthorisations.tenantId, input.tenantId),
        eq(tables.deviceAuthorisations.deviceId, input.deviceId),
        eq(tables.deviceAuthorisations.source, input.source),
      ),
    );

  if (existing === undefined) {
    const [row] = await tx
      .insert(tables.deviceAuthorisations)
      .values({
        id: newId(),
        tenantId: input.tenantId,
        deviceId: input.deviceId,
        source: input.source,
        granted: true,
        grantedBy: input.grantedBy,
        grantedAt: new Date(input.nowMs),
        detail: input.detail ?? {},
      })
      .returning();
    return toView(row!);
  }

  // Re-granting after a revocation is a fresh consent: the old timeline stays in the columns it
  // was written to, and we do not silently clear the revocation time.
  const [row] = await tx
    .update(tables.deviceAuthorisations)
    .set({
      granted: true,
      grantedBy: input.grantedBy,
      grantedAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
      detail: input.detail ?? (existing.detail as Record<string, unknown>),
    })
    .where(eq(tables.deviceAuthorisations.id, existing.id))
    .returning();

  return toView(row!);
}

export async function revokeSource(
  tx: Tx,
  input: { tenantId: string; deviceId: string; source: DeviceSource; nowMs: number },
): Promise<boolean> {
  const [row] = await tx
    .update(tables.deviceAuthorisations)
    .set({ granted: false, revokedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(
      and(
        eq(tables.deviceAuthorisations.tenantId, input.tenantId),
        eq(tables.deviceAuthorisations.deviceId, input.deviceId),
        eq(tables.deviceAuthorisations.source, input.source),
        eq(tables.deviceAuthorisations.granted, true),
      ),
    )
    .returning({ id: tables.deviceAuthorisations.id });

  return row !== undefined;
}

export async function listAuthorisations(
  db: Db,
  tenantId: string,
  deviceId: string,
): Promise<readonly AuthorisationView[]> {
  const rows = await db
    .select()
    .from(tables.deviceAuthorisations)
    .where(
      and(
        eq(tables.deviceAuthorisations.tenantId, tenantId),
        eq(tables.deviceAuthorisations.deviceId, deviceId),
      ),
    )
    .orderBy(tables.deviceAuthorisations.source);
  return rows.map(toView);
}

/** The single gate every collection path must pass. */
export async function assertSourceGranted(
  db: Db | Tx,
  tenantId: string,
  deviceId: string,
  source: DeviceSource,
): Promise<void> {
  const [row] = await db
    .select({ granted: tables.deviceAuthorisations.granted })
    .from(tables.deviceAuthorisations)
    .where(
      and(
        eq(tables.deviceAuthorisations.tenantId, tenantId),
        eq(tables.deviceAuthorisations.deviceId, deviceId),
        eq(tables.deviceAuthorisations.source, source),
        eq(tables.deviceAuthorisations.granted, true),
        isNull(tables.deviceAuthorisations.revokedAt),
      ),
    );

  if (row === undefined) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      `the user has not authorised ${source} on this device`,
      {
        details: { device_id: deviceId, source },
      },
    );
  }
}

function toView(row: typeof tables.deviceAuthorisations.$inferSelect): AuthorisationView {
  return {
    device_id: row.deviceId,
    source: row.source,
    granted: row.granted,
    granted_by: row.grantedBy,
    granted_at: row.grantedAt?.toISOString() ?? null,
    revoked_at: row.revokedAt?.toISOString() ?? null,
    detail: (row.detail as Record<string, unknown>) ?? {},
  };
}
