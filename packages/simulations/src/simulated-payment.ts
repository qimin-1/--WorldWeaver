/**
 * Simulated payment provider.
 *
 * Behaviour that matters for the loop:
 *  - **Token required.** The charge is refused unless the caller presents the token held by the
 *    provider — the token arrives through a SecretGrant, so a call without a grant fails.
 *  - **Idempotent by key.** The same idempotency key returns the original receipt; a replay
 *    never charges twice.
 *  - **Timeout is not failure.** In `timeout` mode the charge is recorded and the caller gets
 *    `unknown`; `lookup` can then settle it. This is the §47.5 reconciliation case.
 */

import { randomUUID } from 'node:crypto';

import type { SimulationOutcome, SimulatedReceipt } from './types.js';

export type PaymentScript = 'succeed' | 'timeout' | 'fail';

export interface ChargeRequest {
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly target: string;
  /** Material obtained from the vault for this task and capability. */
  readonly token: string;
}

/** A simulated account limit, so an obviously wrong amount is refused rather than "paid". */
const MAX_SIMULATED_AMOUNT_MINOR = 100_000;

export class SimulatedPaymentProvider {
  readonly id = 'sim.payment';

  private readonly receipts = new Map<string, SimulatedReceipt>();
  private readonly byExternalId = new Map<string, SimulatedReceipt>();

  constructor(
    private readonly expectedToken: string,
    private script: PaymentScript = 'succeed',
  ) {}

  /** Tests flip the script to exercise timeout and failure paths. */
  setScript(script: PaymentScript): void {
    this.script = script;
  }

  async charge(request: ChargeRequest): Promise<SimulationOutcome> {
    // Replay before validation: if this exact action already happened, the answer is the receipt,
    // not a second charge.
    const existing = this.receipts.get(request.idempotencyKey);
    if (existing !== undefined) return { kind: 'succeeded', receipt: existing };

    if (request.token !== this.expectedToken) {
      return {
        kind: 'failed',
        code: 'UNAUTHORIZED_SIM',
        message: 'the grant material was not accepted',
      };
    }
    if (!Number.isInteger(request.amountMinor) || request.amountMinor <= 0) {
      return {
        kind: 'failed',
        code: 'INVALID_AMOUNT',
        message: 'amount must be a positive integer',
      };
    }
    if (request.amountMinor > MAX_SIMULATED_AMOUNT_MINOR) {
      return {
        kind: 'failed',
        code: 'LIMIT_EXCEEDED',
        message: 'above the simulated account limit',
      };
    }
    if (this.script === 'fail') {
      return { kind: 'failed', code: 'DECLINED_SIM', message: 'the simulated provider declined' };
    }

    const externalId = `sim-order-${randomUUID()}`;
    const receipt: SimulatedReceipt = {
      simulated: true,
      provider: this.id,
      externalId,
      at: new Date().toISOString(),
      detail: {
        amount_minor: request.amountMinor,
        currency: request.currency,
        target: request.target,
      },
    };
    this.receipts.set(request.idempotencyKey, receipt);
    this.byExternalId.set(externalId, receipt);

    if (this.script === 'timeout') {
      // The order exists; the caller just does not learn about it. Reconciliation must find it.
      return { kind: 'unknown', reason: 'provider did not answer in time', externalId };
    }

    return { kind: 'succeeded', receipt };
  }

  /** Reconcile by external id (§47.5): never retry the charge, ask what happened. */
  async lookup(externalId: string): Promise<SimulationOutcome> {
    const receipt = this.byExternalId.get(externalId);
    if (receipt === undefined) {
      return { kind: 'failed', code: 'NOT_FOUND', message: 'no such simulated order' };
    }
    return { kind: 'succeeded', receipt };
  }

  /** Test helper: how many distinct charges were recorded. */
  chargeCount(): number {
    return this.receipts.size;
  }
}
