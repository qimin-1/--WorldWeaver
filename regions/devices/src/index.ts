/**
 * Public surface of the devices region (§35.12).
 */

export {
  DEVICE_CHANNELS,
  DEVICE_PLATFORMS,
  HEALTH_STATES,
  findDevice,
  listDevices,
  registerDevice,
  reportHealth,
  revokeDevice,
  type DeviceChannel,
  type DevicePlatform,
  type DeviceView,
  type HealthState,
} from './registry.js';
export {
  DEVICE_SOURCES,
  assertSourceGranted,
  grantSource,
  listAuthorisations,
  revokeSource,
  type AuthorisationView,
  type DeviceSource,
} from './authorisations.js';
export {
  ADB_SOURCES,
  AdbConnector,
  SimulatedDeviceConnector,
  type AdbPort,
  type DeviceConnector,
  type DevicePayload,
} from './connectors.js';
export { collectDeviceObservation, type DeviceIntakeResult } from './observations.js';
