/**
 * Capability catalogue and risk model (WH-SPEC-001 §11.1, §23.5).
 *
 * A capability is a *semantic* contract, not a vendor feature: `server.service.restart.v1`
 * says what it does and what it costs, and any provider may implement it. That is why the
 * definition below has no provider field — the provider binding lives in the catalogue's
 * provider table (§11.3).
 *
 * Two things this module gets right that are easy to get wrong:
 *
 *  - **Risk is a function of the capability AND the argument (§23.5 last line).** Writing a
 *    file into a temp directory is R1; writing into system configuration is R3. So risk is
 *    evaluated by a function that sees the call, not just a static column.
 *  - **"Read-only" is a claim the system verifies, not a label it trusts (§31.4).** A
 *    capability declared read-only that performs a write is a contract failure, which is why
 *    the contract tests assert absence of side effects.
 */

import { ProtocolError } from '@world-harness/protocol';

export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3', 'R4'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const RISK_RANK: Readonly<Record<RiskLevel, number>> = {
  R0: 0,
  R1: 1,
  R2: 2,
  R3: 3,
  R4: 4,
};

export function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

/** Default control per §23.5. R4 is never automatic, even with approval. */
export const RISK_DEFAULT_APPROVAL: Readonly<Record<RiskLevel, CapabilityApproval>> = {
  R0: 'none',
  R1: 'none',
  R2: 'policy',
  R3: 'human_required',
  R4: 'forbidden',
};

export const LEASE_MODES = ['shared', 'limited', 'exclusive', 'resource_exclusive'] as const;
export type LeaseMode = (typeof LEASE_MODES)[number];

/** True when the mode forbids a second concurrent holder of the same resource. */
export function isExclusiveMode(mode: LeaseMode): boolean {
  return mode === 'exclusive' || mode === 'resource_exclusive';
}

export const CAPABILITY_APPROVALS = ['none', 'policy', 'human_required', 'forbidden'] as const;
export type CapabilityApproval = (typeof CAPABILITY_APPROVALS)[number];

export const UNKNOWN_RESULT_POLICIES = [
  'reconcile_before_retry',
  'fail',
  'query_then_retry',
] as const;
export type UnknownResultPolicy = (typeof UNKNOWN_RESULT_POLICIES)[number];

/** The full capability declaration (§11.1, §37.3). */
export interface CapabilityDefinition {
  readonly name: string;
  readonly version: number;
  readonly description: string;
  readonly input_schema_ref: string;
  readonly output_schema_ref: string;
  readonly read_only: boolean;
  readonly side_effects: boolean;
  readonly risk: RiskLevel;
  readonly approval: CapabilityApproval;
  readonly lease_mode: LeaseMode;
  readonly async: boolean;
  readonly cancel_supported: boolean;
  readonly supports_result_query: boolean;
  readonly unknown_result_policy: UnknownResultPolicy;
  readonly timeout_seconds: number;
  readonly max_sensitivity: 'public' | 'internal' | 'private' | 'sensitive' | 'secret';
  /** Template for the resource key, e.g. `node:{node_id}:service:{service_name}`. */
  readonly resource_key_template?: string;
  /** Which argument fields form the idempotency key (§37.3). */
  readonly idempotency_key_fields?: readonly string[];
  /** Evidence the verifier needs before the task may be marked verified (§13.2). */
  readonly required_evidence?: readonly ('E0' | 'E1' | 'E2' | 'E3' | 'E4')[];
}

/**
 * Validate a declaration at registration time.
 *
 * The cross-field rules below are not style checks — each one describes a way the system
 * would mislead itself if the declaration were accepted:
 *  - `read_only` + `side_effects` together is contradictory and would let a verifier skip a
 *    write check;
 *  - an async capability without result query or cancel cannot be reconciled, so it would
 *    become a permanent `result_unknown` (§11.5);
 *  - R3/R4 with `approval: none` would let a restart or a payment run unattended (§23.5).
 */
export function validateCapability(definition: CapabilityDefinition): void {
  if (!definition.name.includes('.')) {
    throw new ProtocolError('VALIDATION_FAILED', 'capability name must be dotted', {
      details: { name: definition.name },
    });
  }
  if (definition.version < 1) {
    throw new ProtocolError('VALIDATION_FAILED', 'capability version must be >= 1');
  }
  if (definition.read_only && definition.side_effects) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a capability cannot be both read_only and side_effects (§11.1)',
    );
  }
  if (!definition.side_effects && definition.lease_mode === 'resource_exclusive') {
    // An exclusive resource lock on something with no side effect starves readers for no
    // reason; it is almost always a copy-paste error.
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'resource_exclusive requires side_effects (a read-only call should not lock a resource)',
    );
  }
  if (definition.async && !definition.supports_result_query && !definition.cancel_supported) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'an async capability needs supports_result_query or cancel_supported, otherwise an interrupted call can never be resolved (§11.5)',
    );
  }
  if (RISK_RANK[definition.risk] >= RISK_RANK.R3 && definition.approval === 'none') {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `risk ${definition.risk} may not be declared with approval 'none' (§23.5)`,
    );
  }
  if (definition.risk === 'R0' && definition.side_effects) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'R0 is read-only public data; it cannot have side effects',
    );
  }
  if (definition.timeout_seconds <= 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'timeout_seconds must be positive');
  }
  if (definition.lease_mode !== 'shared' && definition.resource_key_template === undefined) {
    // Without a resource key there is nothing to lock, so the mode would silently degrade to
    // 'shared' while claiming exclusivity.
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `lease mode ${definition.lease_mode} requires a resource_key_template`,
    );
  }
}

/**
 * Render a resource key from a template and call arguments.
 *
 * Missing placeholders are an error rather than an empty segment: `node::service:api` would
 * collide across nodes and silently serialise unrelated work.
 */
export function renderResourceKey(template: string, args: Record<string, unknown>): string {
  const rendered = template.replace(/\{([a-z0-9_]+)\}/g, (_match, key: string) => {
    const value = args[key];
    if (value === undefined || value === null || String(value).length === 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `resource key template needs '${key}' but the call did not supply it`,
        { details: { template, missing: key } },
      );
    }
    return String(value);
  });

  if (rendered.includes('{') || rendered.includes('}')) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `unresolved placeholder in resource key ${rendered}`,
      {
        details: { template, rendered },
      },
    );
  }
  return rendered;
}

/**
 * Context-dependent risk escalation (§23.5).
 *
 * A declaration states the floor; the actual call may be worse. Examples the spec names:
 * a file write into a temporary directory is R1, into system configuration R3; a read of a
 * public page is R0, a read of an internal admin endpoint is R2.
 *
 * The evaluator is a caller-supplied rule so each region can express its own escalation
 * without changing the core (§17.10).
 */
export type RiskEscalation = (args: Record<string, unknown>, declared: RiskLevel) => RiskLevel;

/** The conservative default: never reduce risk, only accept the declaration. */
export const defaultEscalation: RiskEscalation = (_args, declared) => declared;

export function effectiveRisk(
  declared: RiskLevel,
  args: Record<string, unknown>,
  escalate: RiskEscalation = defaultEscalation,
): RiskLevel {
  const escalated = escalate(args, declared);
  // An escalation function may never LOWER the declared risk — a provider could otherwise
  // argue its way out of an approval by declaring R3 and escalating to R1.
  return maxRisk(declared, escalated);
}

/**
 * Evidence grade required for a risk level (§13.2).
 *
 * R0–R1 can rely on the provider receipt; a real-world action needs independent state; a
 * payment needs an external receipt.
 */
export function requiredEvidenceFor(
  risk: RiskLevel,
): readonly ('E0' | 'E1' | 'E2' | 'E3' | 'E4')[] {
  switch (risk) {
    case 'R0':
      return ['E0'];
    case 'R1':
      return ['E1'];
    case 'R2':
      return ['E2'];
    case 'R3':
      return ['E2', 'E3'];
    case 'R4':
      return ['E2', 'E3', 'E4'];
  }
}
