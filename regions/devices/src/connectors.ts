/**
 * Device connectors (§35.12).
 *
 * The ADB connector talks to a port with **named methods** — `listDevices`, `readBattery`,
 * `listPackages` — and no method takes arguments. There is therefore no argument vector a caller
 * could influence, which removes the command-injection surface structurally rather than by
 * validating strings. The implementation of the port is expected to run `adb` with
 * `shell: false` and a fixed argument list.
 *
 * The simulated connector exists because this build has no attached device. It says so on every
 * payload (`simulated: true`), so a demo cannot be mistaken for a verified integration — the
 * execution record lists real-device collection as unverified.
 */

import { ProtocolError } from '@world-harness/protocol';

import { DEVICE_SOURCES, type DeviceSource } from './authorisations.js';

export interface DevicePayload {
  readonly simulated: boolean;
  readonly source: DeviceSource;
  readonly collectedAt: string;
  readonly data: Record<string, unknown>;
}

export interface DeviceConnector {
  readonly kind: string;
  health(): Promise<{ readonly healthy: boolean; readonly detail?: string }>;
  collect(source: DeviceSource, nowMs: number): Promise<DevicePayload>;
}

/**
 * The only operations the ADB channel exposes.
 *
 * No parameters anywhere: a caller selects an operation by its name, not by supplying a command.
 */
export interface AdbPort {
  listDevices(): Promise<string>;
  readBattery(): Promise<string>;
  listPackages(): Promise<string>;
}

/** Which sources the ADB channel can serve. The rest belong to the app channel. */
export const ADB_SOURCES: readonly DeviceSource[] = ['battery', 'app_list'];

export class AdbConnector implements DeviceConnector {
  readonly kind = 'adb';

  constructor(private readonly adb: AdbPort) {}

  async health(): Promise<{ healthy: boolean; detail?: string }> {
    try {
      const output = await this.adb.listDevices();
      return { healthy: output.includes('device'), detail: output.trim().slice(0, 200) };
    } catch {
      // An ADB outage is reported as ADB being unhealthy; it says nothing about the app channel.
      return { healthy: false, detail: 'adb did not answer' };
    }
  }

  async collect(source: DeviceSource, nowMs: number): Promise<DevicePayload> {
    if (!(DEVICE_SOURCES as readonly string[]).includes(source)) {
      throw new ProtocolError('VALIDATION_FAILED', `unknown device source "${source}"`);
    }
    if (!ADB_SOURCES.includes(source)) {
      throw new ProtocolError(
        'PERMISSION_DENIED',
        `the ADB channel does not serve "${source}"; the app channel must collect it`,
        { details: { supported: ADB_SOURCES } },
      );
    }

    let output: string;
    try {
      output = source === 'battery' ? await this.adb.readBattery() : await this.adb.listPackages();
    } catch {
      throw new ProtocolError('NODE_OFFLINE', 'adb collection failed');
    }

    return {
      simulated: false,
      source,
      collectedAt: new Date(nowMs).toISOString(),
      data: { output: output.trim().slice(0, 8_000) },
    };
  }
}

/**
 * The simulated connector.
 *
 * Values are obviously synthetic (a fixed percentage, a placeholder package list) and every payload
 * carries `simulated: true`.
 */
export class SimulatedDeviceConnector implements DeviceConnector {
  readonly kind = 'simulated';

  async health(): Promise<{ healthy: boolean; detail?: string }> {
    return { healthy: true, detail: 'simulated device channel' };
  }

  async collect(source: DeviceSource, nowMs: number): Promise<DevicePayload> {
    const data: Record<string, unknown> =
      source === 'battery'
        ? { level_percent: 87, charging: false }
        : source === 'app_list'
          ? { packages: ['com.example.reader', 'com.example.notes'] }
          : source === 'notifications'
            ? { count: 3, categories: ['message', 'reminder'] }
            : { note: 'no synthetic payload is defined for this source' };

    return {
      simulated: true,
      source,
      collectedAt: new Date(nowMs).toISOString(),
      data,
    };
  }
}
