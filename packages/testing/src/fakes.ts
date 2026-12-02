/**
 * Deterministic test facilities (WH-SPEC-001 §48.1 WP-00-05).
 *
 * The system must be testable without a real model, a real node or a real region. These fakes are
 * intentionally small: a fake that reimplements the production logic would test itself, so each
 * one only records calls and returns scripted outcomes.
 */

import { FixedClock, type Clock } from '@world-harness/protocol';

export interface FakeOutcome {
  readonly kind: 'succeeded' | 'failed' | 'timeout';
  readonly output?: unknown;
  readonly errorCode?: string;
  readonly externalOperationId?: string;
}

/** Fixed clock with explicit advancement — no test may depend on wall time (§31.2). */
export function fixedClock(start = '2026-12-02T00:00:00.000Z'): FixedClock {
  return new FixedClock(start);
}

/** A clock whose `now()` is a supplied function; useful when a test controls a counter. */
export function clockFrom(nowMs: () => number): Clock {
  return { now: () => new Date(nowMs()) };
}

export class FaultInjector {
  private readonly outcomes: FakeOutcome[] = [];

  /** Queue one outcome for the next call. */
  push(outcome: FakeOutcome): void {
    this.outcomes.push(outcome);
  }

  failNext(errorCode = 'PROVIDER_UNHEALTHY'): void {
    this.push({ kind: 'failed', errorCode });
  }

  timeoutNext(): void {
    this.push({ kind: 'timeout' });
  }

  succeedNext(output: unknown = { ok: true }, externalOperationId?: string): void {
    this.push({
      kind: 'succeeded',
      output,
      ...(externalOperationId === undefined ? {} : { externalOperationId }),
    });
  }

  /** Default outcome when the queue is empty. */
  take(defaultOutcome: FakeOutcome = { kind: 'succeeded', output: { ok: true } }): FakeOutcome {
    return this.outcomes.shift() ?? defaultOutcome;
  }

  get pending(): number {
    return this.outcomes.length;
  }
}

export interface RegionAdapterCall {
  readonly capability: string;
  readonly input: Record<string, unknown>;
}

/**
 * A region adapter that answers from a script.
 *
 * It implements the same shape a real adapter must expose (health + invoke + declared
 * capabilities) without pretending to be one: `calls` is the assertion surface.
 */
export class FakeRegionAdapter {
  readonly name: string;
  readonly capabilities: readonly string[];
  readonly calls: RegionAdapterCall[] = [];
  readonly faults = new FaultInjector();
  healthy = true;
  healthReason: string | null = null;

  constructor(
    options: {
      readonly name?: string;
      readonly capabilities?: readonly string[];
    } = {},
  ) {
    this.name = options.name ?? 'fake-region';
    this.capabilities = options.capabilities ?? ['fake.items.read.v1', 'fake.items.write.v1'];
  }

  async health(): Promise<{ readonly healthy: boolean; readonly reason: string | null }> {
    return { healthy: this.healthy, reason: this.healthReason };
  }

  async invoke(
    capability: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<FakeOutcome> {
    this.calls.push({ capability, input });
    if (signal?.aborted === true) {
      return { kind: 'failed', errorCode: 'EXECUTION_TIMEOUT' };
    }
    if (!this.capabilities.includes(capability)) {
      return { kind: 'failed', errorCode: 'PERMISSION_DENIED' };
    }
    return this.faults.take();
  }
}

export interface NodeCommand {
  readonly message_id: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
}

/** A node transport that records sent messages and serves queued centre commands. */
export class FakeNodeTransport {
  readonly sent: { readonly kind: string; readonly payload: Record<string, unknown> }[] = [];
  private readonly commands: NodeCommand[] = [];

  enqueueCommand(command: NodeCommand): void {
    this.commands.push(command);
  }

  async send(kind: string, payload: Record<string, unknown>): Promise<readonly NodeCommand[]> {
    this.sent.push({ kind, payload });
    const ready = this.commands.slice();
    this.commands.length = 0;
    return ready;
  }

  get queuedCommands(): number {
    return this.commands.length;
  }
}

/** A synthetic observation fixture: no personal data, stable ids, explicit timestamps. */
export function syntheticObservation(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tenant_id: 'tenant-synthetic',
    node_id: 'node-synthetic',
    connector_id: 'connector-fixture',
    external_id: 'fixture-0001',
    subject_type: 'device',
    subject_id: 'device-synthetic',
    observation_type: 'battery.level',
    occurred_at: '2026-12-02T00:00:00.000Z',
    observed_at: '2026-12-02T00:00:01.000Z',
    received_at: '2026-12-02T00:00:02.000Z',
    sensitivity: 'internal',
    normalized_data: { percent: 42 },
    ...overrides,
  };
}

/** A synthetic high-risk preview with a masked phone number. */
export function syntheticApprovalPreview(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    phone_masked: '138****0000',
    amount: 50,
    currency: 'CNY',
    ...overrides,
  };
}
