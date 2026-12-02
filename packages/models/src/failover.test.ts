/**
 * Multi-provider downgrade matrix (WH-SPEC-001 §9.2, §9.4; acceptance AG-03).
 *
 * "Primary model provider fails" is only half the gate; the other half is that the downgrade is
 * *controlled*. This file pins the matrix down:
 *
 *  - a chain of three providers: the first two fail, the third serves, and the result reports
 *    which rung served it (`routeCostRank`) so the downgrade is visible to the caller;
 *  - a cheaper fallback that is not cleared for the request's sensitivity is never called —
 *    not "called and discarded";
 *  - a request-level error (permission) stops the chain instead of trying more providers;
 *  - when every candidate fails, the error names each one, so an operator can see what was tried.
 *
 * Existing `gateway.test.ts` covers single-hop failover and the breaker; this file is the
 * ordered matrix the acceptance row asks for.
 */

import { describe, expect, it } from 'vitest';

import { ProtocolError } from '@world-harness/protocol';

import { ModelGateway, type ModelRoute } from './gateway.js';
import { AlwaysFailingProvider, FakeProvider } from './fake-provider.js';

function request(sensitivity: 'internal' | 'sensitive' = 'internal') {
  return {
    model: 'fake-small',
    messages: [{ role: 'user' as const, content: 'hello' }],
    sensitivity,
    requestId: 'req-1',
  };
}

function route(
  provider: ModelRoute['provider'],
  slug: string,
  costRank: number,
  maxSensitivity: ModelRoute['maxSensitivity'] = 'internal',
): ModelRoute {
  return {
    provider,
    providerSlug: slug,
    model: 'fake-small',
    maxSensitivity,
    costRank,
    enabled: true,
  };
}

const budget = { remainingMinor: null, spentMinor: 0 };

describe('provider downgrade matrix (AG-03)', () => {
  it('walks the chain primary → secondary → tertiary and reports the rung that served', async () => {
    const primary = new AlwaysFailingProvider();
    const secondary = new AlwaysFailingProvider();
    const tertiary = new FakeProvider({ slug: 'tertiary' });

    const gateway = new ModelGateway({
      routes: [
        route(primary, 'primary', 1),
        route(secondary, 'secondary', 2),
        route(tertiary, 'tertiary', 3),
      ],
      retry: { maxAttempts: 1, baseDelayMs: 0 },
      sleep: async () => undefined,
    });

    const result = await gateway.call({ request: request(), budget });

    expect(result.providerSlug).toBe('tertiary');
    expect(result.routeCostRank).toBe(3);
    expect(primary.getAttempts()).toBe(1);
    expect(secondary.getAttempts()).toBe(1);
    expect(tertiary.received()).toHaveLength(1);
  });

  it('never contacts a fallback that is not cleared for the data (§9.2)', async () => {
    const primary = new AlwaysFailingProvider();
    // Cheaper than the primary and fully healthy — but only cleared for `internal`.
    const unclear = new FakeProvider({ slug: 'unclear' });

    const gateway = new ModelGateway({
      routes: [route(primary, 'primary', 2, 'sensitive'), route(unclear, 'unclear', 1, 'internal')],
      retry: { maxAttempts: 1, baseDelayMs: 0 },
    });

    await expect(gateway.call({ request: request('sensitive'), budget })).rejects.toMatchObject({
      code: 'PROVIDER_UNHEALTHY',
    });

    expect(primary.getAttempts()).toBe(1);
    // The whole point: privacy is checked before the call, so the uncleared provider sees zero.
    expect(unclear.received()).toHaveLength(0);
  });

  it('stops on a request-level error instead of downgrading the request', async () => {
    const primary = new FakeProvider({ slug: 'primary' }).script({
      kind: 'error',
      code: 'PERMISSION_DENIED',
      message: 'the caller may not use this model',
    });
    const secondary = new FakeProvider({ slug: 'secondary' });

    const gateway = new ModelGateway({
      routes: [route(primary, 'primary', 1), route(secondary, 'secondary', 2)],
      retry: { maxAttempts: 1, baseDelayMs: 0 },
    });

    await expect(gateway.call({ request: request(), budget })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    expect(secondary.received()).toHaveLength(0);
  });

  it('names every provider it tried when all of them fail', async () => {
    const first = new AlwaysFailingProvider();
    const second = new AlwaysFailingProvider();

    const gateway = new ModelGateway({
      routes: [route(first, 'first', 1), route(second, 'second', 2)],
      retry: { maxAttempts: 1, baseDelayMs: 0 },
    });

    try {
      await gateway.call({ request: request(), budget });
      throw new Error('expected the call to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      const error = err as ProtocolError;
      expect(error.code).toBe('PROVIDER_UNHEALTHY');
      const tried = error.details?.['tried'] as string[];
      expect(tried).toHaveLength(2);
      expect(tried[0]).toContain('first');
      expect(tried[1]).toContain('second');
    }
  });

  it('does not downgrade across a budget refusal', async () => {
    // 10 minor units per token makes a two-token prompt cost far more than the budget.
    const primary = new FakeProvider({
      slug: 'primary',
      costPer1kInput: 10_000,
      costPer1kOutput: 10_000,
    });
    const secondary = new FakeProvider({ slug: 'secondary' });

    const gateway = new ModelGateway({
      routes: [route(primary, 'primary', 1), route(secondary, 'secondary', 2)],
      retry: { maxAttempts: 1, baseDelayMs: 0 },
    });

    await expect(
      gateway.call({
        request: { ...request(), maxOutputTokens: 1000 },
        budget: { remainingMinor: 1, spentMinor: 0 },
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });

    // A cheaper provider exists but the task cannot afford the primary's estimate; silently
    // switching would spend money the caller said it did not have.
    expect(secondary.received()).toHaveLength(0);
  });

  it('skips a route whose breaker is already open, and says so', async () => {
    const flaky = new AlwaysFailingProvider();
    const healthy = new FakeProvider({ slug: 'healthy' });

    const gateway = new ModelGateway({
      routes: [route(flaky, 'flaky', 1), route(healthy, 'healthy', 2)],
      retry: { maxAttempts: 1, baseDelayMs: 0 },
      breaker: { failureThreshold: 1, openMs: 60_000 },
    });

    // First call trips the breaker on `flaky` and succeeds on `healthy`.
    const first = await gateway.call({ request: request(), budget });
    expect(first.providerSlug).toBe('healthy');

    // Second call never touches `flaky`; the healthy route serves again.
    const second = await gateway.call({ request: request(), budget });
    expect(second.providerSlug).toBe('healthy');
    expect(flaky.getAttempts()).toBe(1);
  });
});
