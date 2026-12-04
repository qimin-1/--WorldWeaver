import { describe, expect, it } from 'vitest';

import type { Sensitivity } from '@world-harness/protocol';

import { FakeProvider } from './fake-provider.js';
import { ModelGateway, type ModelRoute } from './gateway.js';
import type { GenerateRequest } from './provider.js';

const noSleep = async (): Promise<void> => {};

function request(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    model: 'fake-small',
    messages: [{ role: 'user', content: 'hello there' }],
    sensitivity: 'internal' as Sensitivity,
    requestId: 'req-1',
    ...overrides,
  };
}

function route(provider: FakeProvider, overrides: Partial<ModelRoute> = {}): ModelRoute {
  return {
    provider,
    providerSlug: provider.slug,
    model: 'fake-small',
    maxSensitivity: 'secret',
    costRank: 1,
    enabled: true,
    ...overrides,
  };
}

describe('ModelGateway — routing and privacy (§9.2)', () => {
  it('serves a request through the only route', async () => {
    const provider = new FakeProvider();
    provider.script({ kind: 'text', content: 'hi' });

    const gateway = new ModelGateway({ routes: [route(provider)], sleep: noSleep });
    const result = await gateway.call({
      request: request(),
      budget: { remainingMinor: 100, spentMinor: 0 },
    });

    expect(result.content).toBe('hi');
    expect(result.providerSlug).toBe('fake');
  });

  it('refuses to send sensitive data to a provider not cleared for it', async () => {
    const provider = new FakeProvider();
    const gateway = new ModelGateway({
      routes: [route(provider, { maxSensitivity: 'internal' })],
      sleep: noSleep,
    });

    await expect(
      gateway.call({
        request: request({ sensitivity: 'sensitive' }),
        budget: { remainingMinor: 100, spentMinor: 0 },
      }),
    ).rejects.toMatchObject({ code: 'VERSION_INCOMPATIBLE' });

    // The provider must not have been contacted at all.
    expect(provider.received()).toHaveLength(0);
  });

  it('enforces the external-sensitive-data switch before contacting a provider', async () => {
    const provider = new FakeProvider({ slug: 'external' });
    provider.script({ kind: 'text', content: 'approved route' });
    const sensitiveRequest = request({ sensitivity: 'sensitive' });
    const budget = { remainingMinor: 100, spentMinor: 0 };
    const externalRoute = route(provider, { external: true });

    const refused = new ModelGateway({ routes: [externalRoute], sleep: noSleep });
    await expect(refused.call({ request: sensitiveRequest, budget })).rejects.toMatchObject({
      code: 'VERSION_INCOMPATIBLE',
    });
    expect(provider.received()).toHaveLength(0);

    const allowed = new ModelGateway({
      routes: [externalRoute],
      allowExternalSensitiveData: true,
      sleep: noSleep,
    });
    await expect(allowed.call({ request: sensitiveRequest, budget })).resolves.toMatchObject({
      content: 'approved route',
    });
  });

  it('picks the cheaper of two equally cleared providers', async () => {
    const cheap = new FakeProvider({ slug: 'cheap' });
    const pricey = new FakeProvider({ slug: 'pricey' });
    cheap.script({ kind: 'text', content: 'cheap-answer' });
    pricey.script({ kind: 'text', content: 'pricey-answer' });

    const gateway = new ModelGateway({
      routes: [route(pricey, { costRank: 9 }), route(cheap, { costRank: 1 })],
      sleep: noSleep,
    });

    const result = await gateway.call({
      request: request(),
      budget: { remainingMinor: 100, spentMinor: 0 },
    });
    expect(result.content).toBe('cheap-answer');
    expect(result.providerSlug).toBe('cheap');
  });

  it('privacy outranks cost: a cheaper route that is not cleared is skipped', async () => {
    const cheapButUnsafe = new FakeProvider({ slug: 'cheap-unsafe' });
    const expensiveButSafe = new FakeProvider({ slug: 'safe' });
    cheapButUnsafe.script({ kind: 'text', content: 'should-not-run' });
    expensiveButSafe.script({ kind: 'text', content: 'safe-answer' });

    const gateway = new ModelGateway({
      routes: [
        route(cheapButUnsafe, { costRank: 1, maxSensitivity: 'internal' }),
        route(expensiveButSafe, { costRank: 50, maxSensitivity: 'sensitive' }),
      ],
      sleep: noSleep,
    });

    const result = await gateway.call({
      request: request({ sensitivity: 'sensitive' }),
      budget: { remainingMinor: 100, spentMinor: 0 },
    });
    expect(result.content).toBe('safe-answer');
    expect(cheapButUnsafe.received()).toHaveLength(0);
  });

  it('skips a route that cannot do structured output instead of faking it (§9.5)', async () => {
    const textOnly = new FakeProvider({
      slug: 'text-only',
      capabilities: { structuredOutput: false },
    });
    const structured = new FakeProvider({ slug: 'structured' });
    textOnly.script({ kind: 'text', content: '{"ok":true}' });
    structured.script({ kind: 'json', payload: { ok: true } });

    const gateway = new ModelGateway({
      routes: [route(textOnly, { costRank: 1 }), route(structured, { costRank: 5 })],
      sleep: noSleep,
    });

    const result = await gateway.call({
      request: request({
        structuredOutput: { name: 'answer', schema: { type: 'object', required: ['ok'] } },
      }),
      budget: { remainingMinor: 100, spentMinor: 0 },
    });
    expect(result.providerSlug).toBe('structured');
    expect(textOnly.received()).toHaveLength(0);
  });

  it('refuses a tool-using request when no route supports tools', async () => {
    const provider = new FakeProvider({ capabilities: { toolCalls: false } });
    const gateway = new ModelGateway({ routes: [route(provider)], sleep: noSleep });

    await expect(
      gateway.call({
        request: request({
          tools: [{ name: 'x', description: 'd', parameters: { type: 'object' } }],
        }),
        budget: { remainingMinor: 100, spentMinor: 0 },
      }),
    ).rejects.toMatchObject({ code: 'VERSION_INCOMPATIBLE' });
  });
});

describe('ModelGateway — budget (§9.6)', () => {
  it('refuses a request whose estimate exceeds the remaining budget', async () => {
    const provider = new FakeProvider({ costPer1kInput: 1000, costPer1kOutput: 1000 });
    const gateway = new ModelGateway({ routes: [route(provider)], sleep: noSleep });

    await expect(
      gateway.call({
        request: request({ maxOutputTokens: 100_000 }),
        budget: { remainingMinor: 1, spentMinor: 500 },
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });

    expect(provider.received()).toHaveLength(0);
  });

  it('does not block when the budget is unlimited', async () => {
    const provider = new FakeProvider({ costPer1kInput: 1000, costPer1kOutput: 1000 });
    provider.script({ kind: 'text', content: 'ok' });
    const gateway = new ModelGateway({ routes: [route(provider)], sleep: noSleep });

    await expect(
      gateway.call({
        request: request({ maxOutputTokens: 100_000 }),
        budget: { remainingMinor: null, spentMinor: 0 },
      }),
    ).resolves.toMatchObject({ content: 'ok' });
  });
});

describe('ModelGateway — failure handling (§9.4)', () => {
  it('fails over to the next route on a provider fault', async () => {
    const broken = new FakeProvider({ slug: 'broken' });
    const healthy = new FakeProvider({ slug: 'healthy' });
    broken.script({ kind: 'error', code: 'PROVIDER_UNHEALTHY', message: 'down' });
    broken.script({ kind: 'error', code: 'PROVIDER_UNHEALTHY', message: 'down' });
    broken.script({ kind: 'error', code: 'PROVIDER_UNHEALTHY', message: 'down' });
    healthy.script({ kind: 'text', content: 'served by healthy' });

    const gateway = new ModelGateway({
      routes: [route(broken, { costRank: 1 }), route(healthy, { costRank: 2 })],
      sleep: noSleep,
      retry: { maxAttempts: 3, baseDelayMs: 1 },
    });

    const result = await gateway.call({
      request: request(),
      budget: { remainingMinor: 100, spentMinor: 0 },
    });
    expect(result.providerSlug).toBe('healthy');
  });

  it('does not retry a permission denial: it is a request problem, not a provider fault', async () => {
    const provider = new FakeProvider({ slug: 'denied', strict: true });
    provider.script(
      { kind: 'error', code: 'PERMISSION_DENIED', message: 'model refuses this action' },
      { kind: 'text', content: 'must not be reached' },
    );

    const gateway = new ModelGateway({
      routes: [route(provider)],
      sleep: noSleep,
      retry: { maxAttempts: 5, baseDelayMs: 1 },
    });

    await expect(
      gateway.call({ request: request(), budget: { remainingMinor: 100, spentMinor: 0 } }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    // Exactly one attempt: a permission denial must not be retried.
    expect(provider.received()).toHaveLength(1);
  });

  it('retries a provider fault up to the configured attempts', async () => {
    const provider = new FakeProvider({ slug: 'transient', strict: true });
    for (let i = 0; i < 3; i += 1) {
      provider.script({ kind: 'error', code: 'MODEL_RATE_LIMITED', message: 'busy' });
    }

    const gateway = new ModelGateway({
      routes: [route(provider)],
      sleep: noSleep,
      retry: { maxAttempts: 3, baseDelayMs: 1 },
    });

    await expect(
      gateway.call({ request: request(), budget: { remainingMinor: 100, spentMinor: 0 } }),
    ).rejects.toMatchObject({ code: 'MODEL_RATE_LIMITED' });
    expect(provider.received()).toHaveLength(3);
  });

  it('opens the breaker after repeated failures and then refuses fast', async () => {
    const provider = new FakeProvider({ slug: 'flaky' });
    // Fail enough times to trip the breaker (3 consecutive), plus retry attempts.
    for (let i = 0; i < 12; i += 1) {
      provider.script({ kind: 'error', code: 'PROVIDER_UNHEALTHY', message: 'down' });
    }

    const gateway = new ModelGateway({
      routes: [route(provider)],
      sleep: noSleep,
      retry: { maxAttempts: 1, baseDelayMs: 1 },
      breaker: { failureThreshold: 2, openMs: 60_000 },
    });

    await expect(
      gateway.call({ request: request(), budget: { remainingMinor: 100, spentMinor: 0 } }),
    ).rejects.toBeTruthy();
    await expect(
      gateway.call({ request: request(), budget: { remainingMinor: 100, spentMinor: 0 } }),
    ).rejects.toBeTruthy();

    // Third call must be refused by the breaker without contacting the provider again.
    const before = provider.received().length;
    await expect(
      gateway.call({ request: request(), budget: { remainingMinor: 100, spentMinor: 0 } }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNHEALTHY' });
    expect(provider.received().length).toBe(before);
  });

  it('propagates caller cancellation as a timeout, not a provider failure', async () => {
    const provider = new FakeProvider();
    provider.script({ kind: 'hang' });

    const gateway = new ModelGateway({ routes: [route(provider)], sleep: noSleep });
    const controller = new AbortController();
    const pending = gateway.call({
      request: request({ timeoutMs: 30 }),
      budget: { remainingMinor: 100, spentMinor: 0 },
      signal: controller.signal,
    });

    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'EXECUTION_TIMEOUT' });
  });
});

describe('ModelGateway — structured output validation (§9.5)', () => {
  it('accepts conforming JSON', () => {
    const spec = {
      name: 'answer',
      schema: {
        type: 'object',
        required: ['verdict', 'score'],
        additionalProperties: false,
        properties: {
          verdict: { type: 'string', enum: ['pass', 'fail'] },
          score: { type: 'integer' },
        },
      },
    };
    expect(ModelGateway.validateStructured(spec, '{"verdict":"pass","score":3}')).toEqual({
      verdict: 'pass',
      score: 3,
    });
  });

  it('rejects invalid JSON', () => {
    expect(() =>
      ModelGateway.validateStructured({ name: 'x', schema: { type: 'object' } }, 'not json'),
    ).toThrow(/not valid JSON/);
  });

  it('rejects a missing required property', () => {
    expect(() =>
      ModelGateway.validateStructured(
        {
          name: 'x',
          schema: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
        },
        '{"b":1}',
      ),
    ).toThrow(/required property is missing/);
  });

  it('rejects a wrong type', () => {
    expect(() =>
      ModelGateway.validateStructured(
        { name: 'x', schema: { type: 'object', properties: { a: { type: 'string' } } } },
        '{"a":5}',
      ),
    ).toThrow(/expected string/);
  });

  it('rejects a value outside the enum', () => {
    expect(() =>
      ModelGateway.validateStructured(
        {
          name: 'x',
          schema: { type: 'object', properties: { v: { type: 'string', enum: ['a', 'b'] } } },
        },
        '{"v":"c"}',
      ),
    ).toThrow(/enum/);
  });

  it('rejects an additional property when the schema forbids it', () => {
    expect(() =>
      ModelGateway.validateStructured(
        {
          name: 'x',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { a: { type: 'string' } },
          },
        },
        '{"a":"ok","extra":1}',
      ),
    ).toThrow(/additional property/);
  });

  it('validates nested arrays', () => {
    const schema = {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        },
      },
    };
    expect(() =>
      ModelGateway.validateStructured({ name: 'x', schema }, '{"items":[{"id":"a"}]}'),
    ).not.toThrow();
    expect(() =>
      ModelGateway.validateStructured({ name: 'x', schema }, '{"items":[{"nope":1}]}'),
    ).toThrow(/required property/);
  });
});

describe('ModelGateway — usage accounting', () => {
  it('records actual usage from the provider, not the estimate', async () => {
    const provider = new FakeProvider({ costPer1kInput: 100, costPer1kOutput: 200 });
    provider.script({ kind: 'text', content: 'x', inputTokens: 1000, outputTokens: 500 });

    const gateway = new ModelGateway({ routes: [route(provider)], sleep: noSleep });
    const result = await gateway.call({
      request: request(),
      budget: { remainingMinor: 10_000, spentMinor: 0 },
    });

    expect(result.usage).toEqual({ inputTokens: 1000, outputTokens: 500 });
    // 1000/1000*100 + 500/1000*200 = 100 + 100 = 200
    expect(result.costMinor).toBe(200);
  });
});
