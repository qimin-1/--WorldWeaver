/**
 * The centre's own executors (WH-SPEC-001 §11.1, §11.3).
 *
 * The device reader is tested without a phone: the seam is `AdbRunner`, and the assertions are
 * about what the fixed script's output becomes. A parser that quietly turns a missing value into
 * a zero would be worse than no parser, so absent values are checked to stay null.
 */

import { describe, expect, it } from 'vitest';

import {
  parseAdbDevices,
  parseDeviceDump,
  readDeviceState,
  type AdbRunner,
  type DeviceState,
} from './executors.js';

const LISTING = [
  'List of devices attached',
  'R3CW7043T4B            device usb:2-1.5 product:b5qksx model:SM_F731N device:b5q transport_id:2',
  '1a6ce196               device usb:4-1.6 product:PGP110 model:PGP110 device:OP5551L1 transport_id:1',
  '',
].join('\n');

const DUMP = [
  '@@MANUFACTURER@@',
  'samsung',
  '@@MODEL@@',
  'SM-F731N',
  '@@ANDROID@@',
  '16',
  '@@BATTERY@@',
  '  AC powered: false',
  '  USB powered: true',
  '  status: 2',
  '  level: 63',
  '  scale: 100',
  '  temperature: 286',
  '@@MEM_TOTAL@@',
  '7346924',
  '@@MEM_AVAILABLE@@',
  '775928',
  '@@DF@@',
  '/dev/block/dm-60  469049240 47539800 421247296      11% /data/user/0',
  '@@THERMAL@@',
  '38000',
  '@@END@@',
  '',
].join('\n');

describe('parseAdbDevices', () => {
  it('reads the serial, state and model from device lines only', () => {
    const devices = parseAdbDevices(LISTING);
    expect(devices.map((device) => device.serial)).toEqual(['R3CW7043T4B', '1a6ce196']);
    expect(devices[0]).toMatchObject({ state: 'device', model: 'SM_F731N' });
    expect(parseAdbDevices('List of devices attached\n')).toEqual([]);
  });
});

describe('parseDeviceDump', () => {
  it('turns the fixed script output into one reading, with absent values left null', () => {
    const state = parseDeviceDump('R3CW7043T4B', DUMP, '2026-12-05T00:00:00.000Z');
    expect(state).toMatchObject({
      device_id: 'R3CW7043T4B',
      model: 'SM-F731N',
      manufacturer: 'samsung',
      android_version: '16',
      online: true,
      battery_percent: 63,
      battery_status: 'charging',
      battery_temperature_c: 28.6,
      thermal_max_c: 38,
      memory_total_bytes: 7_346_924 * 1024,
      memory_used_bytes: (7_346_924 - 775_928) * 1024,
      storage_total_bytes: 469_049_240 * 1024,
      storage_used_bytes: 47_539_800 * 1024,
      storage_available_bytes: 421_247_296 * 1024,
      observed_at: '2026-12-05T00:00:00.000Z',
    });
  });

  it('leaves every value it did not receive null', () => {
    const state = parseDeviceDump('serial', '@@MODEL@@\nphone\n@@END@@\n', 'now');
    expect(state.model).toBe('phone');
    expect(state.battery_percent).toBeNull();
    expect(state.memory_total_bytes).toBeNull();
    expect(state.storage_total_bytes).toBeNull();
    expect(state.thermal_max_c).toBeNull();
  });
});

describe('readDeviceState', () => {
  const runnerFor = (overrides: { readonly listing?: string; readonly dump?: string } = {}) => {
    const calls: string[][] = [];
    const runner: AdbRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === 'devices') {
        return { stdout: overrides.listing ?? LISTING, stderr: '', code: 0 };
      }
      return { stdout: overrides.dump ?? DUMP, stderr: '', code: 0 };
    };
    return { runner, calls };
  };

  it('reads every connected device', async () => {
    const { runner } = runnerFor();
    const outcome = await readDeviceState({}, runner);
    expect(outcome.kind).toBe('succeeded');
    if (outcome.kind !== 'succeeded') throw new Error('expected a reading');
    const devices = (outcome.output as { devices: readonly DeviceState[] }).devices;
    expect(devices).toHaveLength(2);
    expect(devices.every((device) => device.online)).toBe(true);
  });

  it('reports an offline device without sending it a command', async () => {
    const listing = [
      'List of devices attached',
      'OFFLINE1               offline model:SM_F731N',
      'R3CW7043T4B            device usb:2-1.5 model:SM_F731N',
      '',
    ].join('\n');
    const { runner, calls } = runnerFor({ listing });
    const outcome = await readDeviceState({}, runner);
    expect(outcome.kind).toBe('succeeded');
    if (outcome.kind !== 'succeeded') throw new Error('expected a reading');
    const devices = (outcome.output as { devices: readonly DeviceState[] }).devices;
    expect(devices.find((device) => device.device_id === 'OFFLINE1')).toMatchObject({
      online: false,
      state: 'offline',
      battery_percent: null,
    });
    expect(calls.some((args) => args[1] === 'OFFLINE1')).toBe(false);
  });

  it('refuses a serial that is not a serial, and a request for a missing device', async () => {
    const invalid = await readDeviceState({ device_id: 'bad serial; reboot' }, async () => {
      throw new Error('must not run adb');
    });
    expect(invalid).toMatchObject({ kind: 'failed', errorCode: 'VALIDATION_FAILED' });

    const { runner } = runnerFor();
    const missing = await readDeviceState({ device_id: 'NOT_THERE' }, runner);
    expect(missing).toMatchObject({ kind: 'failed', errorCode: 'DEVICE_NOT_FOUND' });
  });

  it('reports adb being unavailable instead of returning an empty success', async () => {
    const outcome = await readDeviceState({}, async () => ({
      stdout: '',
      stderr: 'adb: not found',
      code: 127,
    }));
    expect(outcome).toMatchObject({ kind: 'failed', errorCode: 'DEVICE_UNAVAILABLE' });
  });
});
