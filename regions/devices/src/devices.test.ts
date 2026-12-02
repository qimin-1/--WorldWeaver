/**
 * Device region tests (§35.12).
 *
 * The gates: each data source is authorised separately; app health and ADB health are independent;
 * an unauthorised source is never collected; the ADB channel only serves the sources it declares;
 * simulated payloads are labelled.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import {
  AdbConnector,
  ADB_SOURCES,
  SimulatedDeviceConnector,
  assertSourceGranted,
  collectDeviceObservation,
  grantSource,
  listAuthorisations,
  registerDevice,
  reportHealth,
  revokeDevice,
  revokeSource,
  type AdbPort,
} from './index.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

class FakeAdb implements AdbPort {
  readonly calls: string[] = [];
  constructor(private readonly fail = false) {}

  private record(name: string): string {
    this.calls.push(name);
    if (this.fail) throw new Error('adb missing');
    return name === 'listDevices'
      ? 'List of devices attached\ndevice product:demo'
      : `output:${name}`;
  }

  async listDevices(): Promise<string> {
    return this.record('listDevices');
  }
  async readBattery(): Promise<string> {
    return this.record('readBattery');
  }
  async listPackages(): Promise<string> {
    return this.record('listPackages');
  }
}

describe.skipIf(!hasTestDatabase)('devices (§35.12)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
  });

  async function phone(name = 'phone-a') {
    return db.transaction(async (tx) =>
      registerDevice(tx, {
        tenantId,
        name,
        platform: 'android',
        channel: 'app',
        appVersion: '0.3.2',
      }),
    );
  }

  it('requires each source to be granted on its own', async () => {
    const device = await phone();

    await db.transaction(async (tx) =>
      grantSource(tx, {
        tenantId,
        deviceId: device.device_id,
        source: 'battery',
        grantedBy: 'user:1',
        nowMs: Date.now(),
      }),
    );

    await expect(
      assertSourceGranted(db, tenantId, device.device_id, 'battery'),
    ).resolves.toBeUndefined();
    // Granting battery must not grant notifications or files.
    await expect(
      assertSourceGranted(db, tenantId, device.device_id, 'notifications'),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      assertSourceGranted(db, tenantId, device.device_id, 'files'),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const grants = await listAuthorisations(db, tenantId, device.device_id);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.source).toBe('battery');
  });

  it('keeps app health and adb health apart', async () => {
    const device = await phone();
    await db.transaction(async (tx) =>
      reportHealth(tx, {
        tenantId,
        deviceId: device.device_id,
        channel: 'app',
        state: 'healthy',
        nowMs: Date.now(),
      }),
    );
    const [row] = await db
      .select()
      .from(tables.devices)
      .where(eq(tables.devices.id, device.device_id));
    expect(row?.appHealth).toBe('healthy');
    expect(row?.adbHealth).toBe('unknown');

    // An ADB outage updates only the ADB column.
    await db.transaction(async (tx) =>
      reportHealth(tx, {
        tenantId,
        deviceId: device.device_id,
        channel: 'adb',
        state: 'offline',
        nowMs: Date.now(),
      }),
    );
    const [after] = await db
      .select()
      .from(tables.devices)
      .where(eq(tables.devices.id, device.device_id));
    expect(after?.adbHealth).toBe('offline');
    expect(after?.appHealth).toBe('healthy');
  });

  it('does not collect an unauthorised source at all', async () => {
    const device = await phone();
    const connector = new SimulatedDeviceConnector();
    let called = false;
    const spy = {
      kind: 'spy',
      health: async () => ({ healthy: true }),
      collect: async (...args: Parameters<SimulatedDeviceConnector['collect']>) => {
        called = true;
        return connector.collect(...args);
      },
    };

    await expect(
      db.transaction(async (tx) =>
        collectDeviceObservation(tx, {
          tenantId,
          deviceId: device.device_id,
          source: 'notifications',
          connector: spy,
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(called).toBe(false);
  });

  it('records a labelled observation once the source is granted, and dedupes a repeat', async () => {
    const device = await phone();
    await db.transaction(async (tx) =>
      grantSource(tx, {
        tenantId,
        deviceId: device.device_id,
        source: 'battery',
        grantedBy: 'user:1',
        nowMs: Date.now(),
      }),
    );
    const connector = new SimulatedDeviceConnector();
    const now = Date.parse('2026-12-02T08:00:00Z');

    const first = await db.transaction(async (tx) =>
      collectDeviceObservation(tx, {
        tenantId,
        deviceId: device.device_id,
        source: 'battery',
        connector,
        nowMs: now,
      }),
    );
    expect(first.outcome).toBe('inserted');
    expect(first.simulated).toBe(true);

    const second = await db.transaction(async (tx) =>
      collectDeviceObservation(tx, {
        tenantId,
        deviceId: device.device_id,
        source: 'battery',
        connector,
        nowMs: now,
      }),
    );
    expect(second.outcome).toBe('merged');
    expect(second.observation_id).toBe(first.observation_id);

    const [row] = await db
      .select()
      .from(tables.observations)
      .where(eq(tables.observations.id, first.observation_id));
    expect(row?.subjectType).toBe('device');
    expect((row?.normalizedData as Record<string, unknown>)['simulated']).toBe(true);
  });

  it('refuses collection from a revoked device even with a grant', async () => {
    const device = await phone();
    await db.transaction(async (tx) =>
      grantSource(tx, {
        tenantId,
        deviceId: device.device_id,
        source: 'battery',
        grantedBy: 'user:1',
        nowMs: Date.now(),
      }),
    );
    await db.transaction(async (tx) =>
      revokeDevice(tx, { tenantId, deviceId: device.device_id, nowMs: Date.now() }),
    );

    await expect(
      db.transaction(async (tx) =>
        collectDeviceObservation(tx, {
          tenantId,
          deviceId: device.device_id,
          source: 'battery',
          connector: new SimulatedDeviceConnector(),
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'NODE_REVOKED' });
  });

  it('revoking one source leaves the others in place', async () => {
    const device = await phone();
    for (const source of ['battery', 'app_list'] as const) {
      await db.transaction(async (tx) =>
        grantSource(tx, {
          tenantId,
          deviceId: device.device_id,
          source,
          grantedBy: 'user:1',
          nowMs: Date.now(),
        }),
      );
    }
    const revoked = await db.transaction(async (tx) =>
      revokeSource(tx, {
        tenantId,
        deviceId: device.device_id,
        source: 'battery',
        nowMs: Date.now(),
      }),
    );
    expect(revoked).toBe(true);

    await expect(
      assertSourceGranted(db, tenantId, device.device_id, 'battery'),
    ).rejects.toBeDefined();
    await expect(
      assertSourceGranted(db, tenantId, device.device_id, 'app_list'),
    ).resolves.toBeUndefined();
  });
});

describe('connectors (§35.12)', () => {
  it('the ADB connector serves only battery and app_list', async () => {
    const adb = new FakeAdb();
    const connector = new AdbConnector(adb);

    await expect(connector.collect('battery', Date.now())).resolves.toMatchObject({
      simulated: false,
    });
    await expect(connector.collect('app_list', Date.now())).resolves.toMatchObject({
      simulated: false,
    });
    await expect(connector.collect('notifications', Date.now())).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    expect(ADB_SOURCES).toEqual(['battery', 'app_list']);
    expect(adb.calls).toEqual(['readBattery', 'listPackages']);
  });

  it('reports an ADB failure as its own health, not as a device fact', async () => {
    const connector = new AdbConnector(new FakeAdb(true));
    await expect(connector.health()).resolves.toMatchObject({ healthy: false });
  });

  it('marks every simulated payload', async () => {
    const connector = new SimulatedDeviceConnector();
    const payload = await connector.collect('battery', Date.now());
    expect(payload.simulated).toBe(true);
    expect(payload.data['level_percent']).toBe(87);
  });
});
