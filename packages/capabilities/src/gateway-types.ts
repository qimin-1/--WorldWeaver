/**
 * Tool-gateway types (WH-SPEC-001 §11.2, §11.3).
 *
 * Split from the implementation so the contract can be read (and imported) without pulling in
 * the pipeline. Everything here is a data shape or a port; no logic.
 */

import type {
  CapabilityApproval,
  CapabilityDefinition,
  LeaseMode,
  RiskLevel,
} from './capability.js';

/** What the provider returns. Deliberately separate from "did the business goal succeed". */
export type ProviderOutcome =
  | { readonly kind: 'succeeded'; readonly output: unknown; readonly externalOperationId?: string }
  | { readonly kind: 'failed'; readonly errorCode: string; readonly message: string }
  | { readonly kind: 'unknown'; readonly reason: string; readonly externalOperationId?: string };

/**
 * The capability executor port: a region adapter or a node implements this.
 *
 * Named `invokeCapability`, and the payload field is `parameters`, to keep the contract
 * unambiguous: this is a typed capability invocation against a declared schema, not a generic
 * "run this string" entry point. Nothing here may execute arbitrary text.
 */
export interface ToolExecutor {
  invokeCapability(call: {
    readonly capability: CapabilityDefinition;
    readonly parameters: Record<string, unknown>;
    readonly resourceKey: string;
    /** Present the fencing check point just before the side effect (§30.6). */
    readonly preWriteCheck: () => Promise<void>;
    readonly signal: AbortSignal;
  }): Promise<ProviderOutcome>;
  /** Ask the provider what happened, for reconciliation (§47.5). */
  lookupOperation?(externalOperationId: string): Promise<ProviderOutcome>;
}

/**
 * How a call identifies the resource it protects.
 *
 * Expressed as the capability plus the call arguments; the lease layer derives the concrete
 * key. The gateway never renders or assembles a key — construction happens in exactly one
 * module (§10.5).
 */
export interface ResourceBinding {
  readonly capability: CapabilityDefinition;
  readonly args: Record<string, unknown>;
}

export interface LeaseHandleLike {
  readonly leaseId: string;
  readonly fencingToken: number;
  readonly expiresAt: string;
  readonly mode: LeaseMode;
  readonly resourceKey: string;
}

/**
 * What the gateway needs from the lease layer; narrow so a fake is trivial.
 *
 * Every call acquires a lease, including `shared` ones. A shared lease records the call in the
 * audit trail but takes no exclusive claim, which is exactly what the spec's `shared` mode means
 * (§10.5) — and it means the gateway always receives the concrete resource key from the lease
 * instead of computing one.
 */
export interface LeasePort {
  acquire(input: {
    readonly tenantId: string;
    readonly presenceSessionId: string;
    readonly taskAttemptId: string;
    readonly capabilityId: string;
    readonly resource: ResourceBinding;
    readonly mode: LeaseMode;
    readonly ttlMs: number;
    readonly nowMs: number;
  }): Promise<LeaseHandleLike>;
  release(tenantId: string, leaseId: string): Promise<void>;
  assertFencing(
    tenantId: string,
    resourceKey: string,
    check: { readonly leaseId: string; readonly fencingToken: number },
    nowMs: number,
  ): Promise<void>;
}

export interface CallContext {
  readonly tenantId: string;
  readonly principalId: string;
  readonly agentInstanceId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly presenceSessionId: string;
  readonly capabilityId: string;
  readonly args: Record<string, unknown>;
  readonly traceId: string;
  readonly idempotencyKey: string;
  /** How old an observation used as input may be (§11.3 step 4). */
  readonly inputObservedAt?: string;
  readonly maxObservationAgeMs?: number;
  /** Set when a human approval was consumed for this exact proposal. */
  readonly approvalId?: string;
  readonly approvalProposalHash?: string;
  /** The hash this call's arguments produce; compared with the approved one. */
  readonly proposalHash?: string;
}

export interface GatewayPorts {
  readonly leases: LeasePort;
  /** Schema check for the arguments; returns errors, empty when valid. */
  validateArgs(capability: CapabilityDefinition, args: Record<string, unknown>): readonly string[];
  /** Task-level authorisation: is this capability in the task's allowed set? */
  authorizeTaskCapability(ctx: CallContext): Promise<void>;
  /** Presence session check (status, expiry, capability in set). */
  checkPresence(ctx: CallContext): Promise<void>;
  /** Approval gate: returns normally or throws APPROVAL_REQUIRED / APPROVAL_STALE. */
  checkApproval(
    ctx: CallContext,
    risk: RiskLevel,
    approvalRequirement: CapabilityApproval,
  ): Promise<void>;
  /** Existing operation for idempotency; null when this is a first attempt. */
  findOperation(
    ctx: CallContext,
  ): Promise<{ readonly id: string; readonly inputHash: string; readonly status: string } | null>;
  createOperation(ctx: CallContext, inputHash: string, risk: RiskLevel): Promise<string>;
  recordProviderOperationId(operationId: string, externalOperationId: string): Promise<void>;
  settleOperation(operationId: string, outcome: ProviderOutcome): Promise<void>;
  assertProviderHealthy(ctx: CallContext): Promise<void>;
  hashArgs(args: Record<string, unknown>): string;
  appendEvent?(eventType: string, data: Record<string, unknown>): Promise<unknown>;
}

export interface CallResult {
  readonly operationId: string;
  readonly providerStatus: 'succeeded' | 'failed' | 'unknown';
  readonly output: unknown;
  readonly errorCode?: string;
  readonly evidenceRequired: readonly string[];
  /** Per §11.3: the gateway never claims business success. */
  readonly verificationRequired: boolean;
  readonly leaseId: string | null;
  readonly externalOperationId: string | null;
}

export interface GatewayOptions {
  readonly capability: CapabilityDefinition;
  readonly escalation?: (args: Record<string, unknown>, declared: RiskLevel) => RiskLevel;
  readonly leaseTtlMs?: number;
  readonly leaseMode?: LeaseMode;
  /** Clock injection for deterministic tests. */
  readonly nowMs?: number;
}
