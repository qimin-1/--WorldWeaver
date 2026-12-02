import { describe, expect, it } from 'vitest';

import type { CapabilityDefinition } from './capability.js';
import { invokeTool } from './invoke.js';
import type {
  CallContext,
  GatewayPorts,
  LeaseHandleLike,
  LeasePort,
  ProviderOutcome,
  ToolExecutor,
} from './gateway-types.js';

function capability(overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition {
  return {
    name: 'server.metrics.read.v1',
    version: 1,
    description: 'read metrics',
    input_schema_ref: 'schema:metrics:1',
    output_schema_ref: 'schema:metrics-out:1',
    read_only: true,
    side_effects: false,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    async: false,
    cancel_supported: false,
    supports_result_query: true,
    unknown_result_policy: 'fail',
    timeout_seconds: 30,
    max_sensitivity: 'internal',
    ...overrides,
  };
}

function context(overrides: Partial<CallContext> = {}): CallContext {
  return {
    tenantId: 'tenant-1',
    principalId: 'agent-1',
    agentInstanceId: 'inst-1',
    taskId: 'task-1',
    attemptId: 'attempt-1',
    presenceSessionId: 'session-1',
    capabilityId: 'cap-1',
    args: { node: 'n1' },
    traceId: 'trace-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

interface Harness {
  readonly ports: GatewayPorts;
  readonly executor: ToolExecutor;
  readonly calls: string[];
  readonly released: string[];
  readonly settled: ProviderOutcome[];
  setOutcome(outcome: ProviderOutcome): void;
  setExisting(existing: { id: string; inputHash: string; status: string } | null): void;
}

function harness(_cap: CapabilityDefinition, overrides: Partial<GatewayPorts> = {}): Harness {
  const calls: string[] = [];
  const released: string[] = [];
  const settled: ProviderOutcome[] = [];

  let outcome: ProviderOutcome = { kind: 'succeeded', output: { value: 1 } };
  let existing: { id: string; inputHash: string; status: string } | null = null;
  let leaseSeq = 0;

  const leasePort: LeasePort = {
    async acquire(input) {
      calls.push(`lease:${input.mode}`);
      leaseSeq += 1;
      const handle: LeaseHandleLike = {
        leaseId: `lease-${leaseSeq}`,
        fencingToken: leaseSeq,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        mode: input.mode,
        resourceKey:
          input.resource.capability.resource_key_template === undefined
            ? `capability:${input.resource.capability.name}`
            : 'node:n1:service:api',
      };
      return handle;
    },
    async release(_tenant, leaseId) {
      released.push(leaseId);
    },
    async assertFencing() {
      calls.push('fencing');
    },
  };

  const ports: GatewayPorts = {
    leases: leasePort,
    validateArgs: () => {
      calls.push('validate');
      return [];
    },
    authorizeTaskCapability: async () => {
      calls.push('authorize');
    },
    checkPresence: async () => {
      calls.push('presence');
    },
    checkApproval: async () => {
      calls.push('approval');
    },
    findOperation: async () => {
      calls.push('find');
      return existing;
    },
    createOperation: async () => {
      calls.push('create');
      return 'op-1';
    },
    recordProviderOperationId: async () => {
      calls.push('record-op');
    },
    settleOperation: async (_id, settledOutcome) => {
      calls.push('settle');
      settled.push(settledOutcome);
    },
    assertProviderHealthy: async () => {
      calls.push('health');
    },
    hashArgs: () => 'hash-1',
    appendEvent: async (type) => {
      calls.push(`event:${type}`);
    },
    ...overrides,
  };

  const executor: ToolExecutor = {
    async invokeCapability(call) {
      calls.push('invoke');
      // The spec requires the executor to present the fencing check before the side effect.
      await call.preWriteCheck();
      return outcome;
    },
  };

  return {
    ports,
    executor,
    calls,
    released,
    settled,
    setOutcome(next) {
      outcome = next;
    },
    setExisting(next) {
      existing = next;
    },
  };
}

function run(cap: CapabilityDefinition, ctx: CallContext, h: Harness) {
  return invokeTool(ctx, h.executor, h.ports, { capability: cap, nowMs: Date.now() });
}

describe('tool pipeline order (§11.3)', () => {
  it('runs checks in the documented order and releases the lease', async () => {
    const cap = capability();
    const h = harness(cap);

    const result = await run(cap, context(), h);

    expect(result.providerStatus).toBe('succeeded');
    // Order matters: authorisation before presence, presence before the operation is created,
    // health before the lease, lease before the invocation. A SHARED lease presents no fencing
    // check because there is no exclusive claim to defend (§10.5).
    expect(h.calls).toEqual([
      'validate',
      'authorize',
      'presence',
      'find',
      'create',
      'health',
      'lease:shared',
      'invoke',
      'settle',
    ]);
    expect(h.released).toEqual(['lease-1']);
  });

  it('never claims business success — verification is always required', async () => {
    const cap = capability();
    const h = harness(cap);
    const result = await run(cap, context(), h);
    expect(result.verificationRequired).toBe(true);
    expect(result.evidenceRequired.length).toBeGreaterThan(0);
  });

  it('releases the lease even when the provider throws', async () => {
    const cap = capability();
    const h = harness(cap);
    // Make the executor blow up: the pipeline turns it into `unknown`, not `failed`.
    const throwing: ToolExecutor = {
      invokeCapability() {
        return Promise.reject(new Error('socket hang up'));
      },
    };
    const result = await invokeTool(context(), throwing, h.ports, {
      capability: cap,
      nowMs: Date.now(),
    });

    expect(result.providerStatus).toBe('unknown');
    // The spec forbids treating an interrupted write as a failure (§6.5).
    expect(h.settled.at(-1)).toMatchObject({ kind: 'unknown' });
    expect(h.calls).toContain('event:tool.result_unknown');
    expect(h.released).toEqual(['lease-1']);
  });
});

describe('idempotency (§12.5)', () => {
  it('replays the original operation for the same key and input', async () => {
    const cap = capability();
    const h = harness(cap);
    h.setExisting({ id: 'op-existing', inputHash: 'hash-1', status: 'succeeded' });

    const result = await run(cap, context(), h);

    expect(result.operationId).toBe('op-existing');
    expect(result.providerStatus).toBe('succeeded');
    // Nothing was executed and no lease was taken.
    expect(h.calls).not.toContain('invoke');
    expect(h.released).toHaveLength(0);
  });

  it('refuses the same key with different input', async () => {
    const cap = capability();
    const h = harness(cap, {
      hashArgs: () => 'hash-2',
      findOperation: async () => ({ id: 'op-existing', inputHash: 'hash-1', status: 'succeeded' }),
    });

    await expect(run(cap, context(), h)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});

describe('freshness (§11.3 step 4)', () => {
  it('refuses an action built on a stale observation', async () => {
    const cap = capability();
    const h = harness(cap);
    const staleAt = new Date(Date.now() - 3_600_000).toISOString();

    await expect(
      run(cap, context({ inputObservedAt: staleAt, maxObservationAgeMs: 60_000 }), h),
    ).rejects.toMatchObject({ code: 'STALE_OBSERVATION' });
    expect(h.calls).not.toContain('invoke');
  });

  it('accepts a fresh observation', async () => {
    const cap = capability();
    const h = harness(cap);
    const freshAt = new Date().toISOString();
    await expect(
      run(cap, context({ inputObservedAt: freshAt, maxObservationAgeMs: 60_000 }), h),
    ).resolves.toBeTruthy();
  });
});

describe('approval gate (§23.5)', () => {
  it('consults the approval port for a capability that requires it', async () => {
    const cap = capability({
      risk: 'R3',
      approval: 'human_required',
      read_only: false,
      side_effects: true,
      lease_mode: 'exclusive',
      resource_key_template: 'node:{node}',
    });
    const h = harness(cap);
    await run(cap, context(), h);
    expect(h.calls).toContain('approval');
    expect(h.calls.indexOf('approval')).toBeLessThan(h.calls.indexOf('invoke'));
  });

  it('refuses a forbidden capability without contacting the provider', async () => {
    const cap = capability({ approval: 'forbidden' });
    const h = harness(cap);
    await expect(run(cap, context(), h)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(h.calls).not.toContain('invoke');
  });
});

describe('validation gate', () => {
  it('stops before any other check when arguments do not match the schema', async () => {
    const cap = capability();
    const h = harness(cap, { validateArgs: () => ['node: required'] });
    await expect(run(cap, context(), h)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    // No authorisation, no presence check, no lease: validation is the first gate.
    expect(h.calls).not.toContain('authorize');
    expect(h.calls).not.toContain('presence');
    expect(h.calls).not.toContain('invoke');
    expect(h.released).toHaveLength(0);
  });
});
