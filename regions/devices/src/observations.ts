/**
 * Device observation intake (§35.12).
 *
 * Collection is gated twice: the source must be authorised for this specific device, and the
 * device must not be revoked. The grant check happens *before* the connector is called, so an
 * unauthorised source produces no collection attempt at all — not a collection that is discarded.
 *
 * Observations land in the same table as every other connector, with `subject_type = 'device'`, so
 * the twin, freshness and dedupe behaviour from the perception stage applies unchanged.
 */

import { ProtocolError } from '@world-harness/protocol';
import { recordObservation } from '@world-harness/observations';
import type { Tx } from '@world-harness/events';

import { assertSourceGranted, type DeviceSource } from './authorisations.js';
import type { DeviceConnector } from './connectors.js';
import { findDevice } from './registry.js';

export interface DeviceIntakeResult {
  readonly observation_id: string;
  readonly outcome: 'inserted' | 'merged';
  readonly simulated: boolean;
  readonly source: DeviceSource;
}

export async function collectDeviceObservation(
  tx: Tx,
  input: {
    tenantId: string;
    deviceId: string;
    source: DeviceSource;
    connector: DeviceConnector;
    nowMs: number;
  },
): Promise<DeviceIntakeResult> {
  const device = await findDevice(tx, input.tenantId, input.deviceId);
  if (device === null) throw new ProtocolError('VALIDATION_FAILED', 'no such device');
  if (device.status === 'revoked') {
    throw new ProtocolError('NODE_REVOKED', 'a revoked device cannot be collected from');
  }

  // Authorisation first: an unauthorised source must not even be read.
  await assertSourceGranted(tx, input.tenantId, input.deviceId, input.source);

  const payload = await input.connector.collect(input.source, input.nowMs);

  const result = await recordObservation(tx, {
    tenantId: input.tenantId,
    nodeId: null,
    connectorId: `device:${device.channel}:${device.name}`,
    externalId: null,
    subjectType: 'device',
    subjectId: device.device_id,
    observationType: input.source,
    occurredAt: payload.collectedAt,
    observedAt: payload.collectedAt,
    receivedAt: new Date(input.nowMs).toISOString(),
    freshnessTtlSeconds: 300,
    confidence: 0.9,
    sensitivity: 'private',
    normalizedData: { ...payload.data, simulated: payload.simulated },
  });

  return {
    observation_id: result.observationId,
    outcome: result.outcome,
    simulated: payload.simulated,
    source: input.source,
  };
}
