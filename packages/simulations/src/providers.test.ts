/**
 * Simulated provider behaviour (§35.9).
 *
 * These run without a database: they pin the provider semantics the loop relies on —
 * idempotency, token requirement, limits, timeout-then-reconcile, and the restart adapter's
 * refusal to target anything but a simulation.
 */

import { describe, expect, it } from 'vitest';

import { SimulatedPaymentProvider } from './simulated-payment.js';
import { SimulatedServiceRestartProvider } from './simulated-restart.js';

const TOKEN = 'sim-token-0123456789abcdef';

function request(overrides: Partial<Parameters<SimulatedPaymentProvider['charge']>[0]> = {}) {
  return {
    idempotencyKey: 'key-1',
    amountMinor: 5000,
    currency: 'CNY',
    target: '138****0000',
    token: TOKEN,
    ...overrides,
  };
}

describe('simulated payment provider', () => {
  it('returns the same receipt for a replayed idempotency key', async () => {
    const provider = new SimulatedPaymentProvider(TOKEN);
    const first = await provider.charge(request());
    const second = await provider.charge(request());

    expect(first.kind).toBe('succeeded');
    expect(second.kind).toBe('succeeded');
    if (first.kind !== 'succeeded' || second.kind !== 'succeeded') return;
    expect(second.receipt.externalId).toBe(first.receipt.externalId);
    expect(provider.chargeCount()).toBe(1);
  });

  it('refuses a charge without the grant material', async () => {
    const provider = new SimulatedPaymentProvider(TOKEN);
    const outcome = await provider.charge(request({ token: 'not-the-token' }));
    expect(outcome).toMatchObject({ kind: 'failed', code: 'UNAUTHORIZED_SIM' });
  });

  it('refuses a non-positive or above-limit amount', async () => {
    const provider = new SimulatedPaymentProvider(TOKEN);
    expect(await provider.charge(request({ amountMinor: 0 }))).toMatchObject({
      code: 'INVALID_AMOUNT',
    });
    expect(await provider.charge(request({ amountMinor: 100_001 }))).toMatchObject({
      code: 'LIMIT_EXCEEDED',
    });
  });

  it('records a timed-out charge so reconciliation can find it', async () => {
    const provider = new SimulatedPaymentProvider(TOKEN, 'timeout');
    const outcome = await provider.charge(request());
    expect(outcome.kind).toBe('unknown');
    if (outcome.kind !== 'unknown' || outcome.externalId === undefined) return;

    const settled = await provider.lookup(outcome.externalId);
    expect(settled.kind).toBe('succeeded');
    // The point of reconciliation: one charge, not two.
    expect(provider.chargeCount()).toBe(1);
  });

  it('reports an unknown order as not found', async () => {
    const provider = new SimulatedPaymentProvider(TOKEN);
    expect(await provider.lookup('sim-order-missing')).toMatchObject({
      kind: 'failed',
      code: 'NOT_FOUND',
    });
  });
});

describe('simulated restart provider', () => {
  const token = 'sim-restart-0123456789abcdef';

  it('restarts an allow-listed unit in a simulation', async () => {
    const provider = new SimulatedServiceRestartProvider(token);
    const outcome = await provider.restart({
      idempotencyKey: 'op-1',
      unit: 'nginx',
      environment: 'simulation',
      token,
    });
    expect(outcome.kind).toBe('succeeded');
    if (outcome.kind !== 'succeeded') return;
    expect(outcome.receipt.simulated).toBe(true);
    expect(outcome.receipt.detail['unit']).toBe('nginx');
  });

  it('refuses any environment other than a simulation, before checking the token', async () => {
    const provider = new SimulatedServiceRestartProvider(token);
    const outcome = await provider.restart({
      idempotencyKey: 'op-2',
      unit: 'nginx',
      environment: 'production',
      token: 'wrong-token',
    });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'NOT_SIMULATION' });
  });

  it('refuses a unit outside the allow-list', async () => {
    const provider = new SimulatedServiceRestartProvider(token);
    const outcome = await provider.restart({
      idempotencyKey: 'op-3',
      unit: 'postgresql',
      environment: 'simulation',
      token,
    });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'UNIT_NOT_ALLOWED' });
  });

  it('requires the grant material', async () => {
    const provider = new SimulatedServiceRestartProvider(token);
    const outcome = await provider.restart({
      idempotencyKey: 'op-4',
      unit: 'nginx',
      environment: 'simulation',
      token: 'nope',
    });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'UNAUTHORIZED_SIM' });
  });
});
