/**
 * Simulated service restart provider.
 *
 * Two refusals are structural, not configuration:
 *  - the target environment must be `simulation`; anything else is refused before a token is even
 *    checked, so this class cannot be pointed at a real host by passing a different argument;
 *  - the unit must be on the adapter's allow-list.
 *
 * Like the payment provider, it requires the grant material, so a restart without a SecretGrant
 * fails. The receipt records a restart that never touched a service.
 */

import { randomUUID } from 'node:crypto';

import type { SimulationOutcome, SimulatedReceipt } from './types.js';

export interface RestartRequest {
  readonly idempotencyKey: string;
  readonly unit: string;
  readonly environment: string;
  readonly token: string;
}

export class SimulatedServiceRestartProvider {
  readonly id = 'sim.server';

  private readonly receipts = new Map<string, SimulatedReceipt>();

  constructor(
    private readonly expectedToken: string,
    private readonly allowedUnits: readonly string[] = ['nginx', 'demo-api'],
  ) {}

  async restart(request: RestartRequest): Promise<SimulationOutcome> {
    const existing = this.receipts.get(request.idempotencyKey);
    if (existing !== undefined) return { kind: 'succeeded', receipt: existing };

    if (request.environment !== 'simulation') {
      return {
        kind: 'failed',
        code: 'NOT_SIMULATION',
        message: 'this adapter only restarts simulated services',
      };
    }
    if (!this.allowedUnits.includes(request.unit)) {
      return {
        kind: 'failed',
        code: 'UNIT_NOT_ALLOWED',
        message: 'the unit is not on the allow-list',
      };
    }
    if (request.token !== this.expectedToken) {
      return {
        kind: 'failed',
        code: 'UNAUTHORIZED_SIM',
        message: 'the grant material was not accepted',
      };
    }

    const receipt: SimulatedReceipt = {
      simulated: true,
      provider: this.id,
      externalId: `sim-restart-${randomUUID()}`,
      at: new Date().toISOString(),
      detail: { unit: request.unit, environment: request.environment, restarted: true },
    };
    this.receipts.set(request.idempotencyKey, receipt);
    return { kind: 'succeeded', receipt };
  }

  /** A simulated health check, used by the independent verifier. */
  async health(unit: string): Promise<{ readonly healthy: boolean; readonly unit: string }> {
    return { healthy: this.allowedUnits.includes(unit), unit };
  }
}
