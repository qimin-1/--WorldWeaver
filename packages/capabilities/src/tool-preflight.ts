/**
 * Tool gateway pipeline, part 1: pre-flight checks (WH-SPEC-001 §11.2, §11.3).
 *
 * Split into two modules so each half is reviewable on its own: this file decides whether a
 * call may proceed, `tool-execution.ts` performs it. The separation is also the boundary that
 * keeps the pre-flight policy free of any execution concerns.
 */

import { ProtocolError } from '@world-harness/protocol';

import { effectiveRisk, requiredEvidenceFor, type CapabilityDefinition } from './capability.js';
import type {
  CallContext,
  CallResult,
  GatewayOptions,
  GatewayPorts,
  ResourceBinding,
} from './gateway-types.js';

/**
 * State which capability a call is about and with what arguments.
 *
 * The lease layer derives the concrete resource key from these two values, so key construction
 * lives in exactly one module (§10.5) and never happens in the policy path.
 */
export function bindingFor(
  capability: CapabilityDefinition,
  args: Record<string, unknown>,
): ResourceBinding {
  return { capability, args };
}

/**
 * Run every check that must pass before a side effect.
 *
 * Order is not arbitrary: cheap local checks run before expensive network ones, and each check
 * that could invalidate the call runs before the operation row is created.
 *
 * Returns the risk level and operation id so the execution half can continue, or a complete
 * result when the call is an idempotent replay.
 */
export async function preflight(
  ctx: CallContext,
  ports: GatewayPorts,
  options: GatewayOptions,
): Promise<{
  readonly risk: ReturnType<typeof effectiveRisk>;
  readonly replay: CallResult | null;
  readonly operationId: string | null;
}> {
  const capability = options.capability;
  const nowMs = options.nowMs ?? Date.now();

  const schemaErrors = ports.validateArgs(capability, ctx.args);
  if (schemaErrors.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'tool arguments do not match the schema', {
      details: { capability: capability.name, errors: schemaErrors },
    });
  }

  await ports.authorizeTaskCapability(ctx);
  await ports.checkPresence(ctx);

  if (ctx.inputObservedAt !== undefined) {
    const age = nowMs - Date.parse(ctx.inputObservedAt);
    const maxAge = ctx.maxObservationAgeMs ?? 300_000;
    if (Number.isNaN(age)) {
      throw new ProtocolError('VALIDATION_FAILED', 'inputObservedAt is not a timestamp');
    }
    if (age > maxAge) {
      throw new ProtocolError(
        'STALE_OBSERVATION',
        'the observation this call relies on is older than allowed; refresh it first',
        { details: { observed_at: ctx.inputObservedAt, age_ms: age, max_age_ms: maxAge } },
      );
    }
  }

  const risk = effectiveRisk(capability.risk, ctx.args, options.escalation);
  if (capability.approval === 'forbidden') {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'this capability can never be executed automatically',
    );
  }
  if (capability.approval !== 'none') {
    await ports.checkApproval(ctx, risk, capability.approval);
  }

  const inputHash = ports.hashArgs(ctx.args);
  const existing = await ports.findOperation(ctx);
  if (existing !== null) {
    if (existing.inputHash !== inputHash) {
      throw new ProtocolError(
        'IDEMPOTENCY_CONFLICT',
        'the same idempotency key was used with different arguments',
        { details: { operation_id: existing.id } },
      );
    }
    // Same key, same input: report the original rather than executing twice (§12.5).
    return {
      risk,
      operationId: null,
      replay: {
        operationId: existing.id,
        providerStatus: existing.status === 'succeeded' ? 'succeeded' : 'unknown',
        output: null,
        verificationRequired: true,
        evidenceRequired: requiredEvidenceFor(risk),
        leaseId: null,
        externalOperationId: null,
      },
    };
  }

  const operationId = await ports.createOperation(ctx, inputHash, risk);
  return { risk, replay: null, operationId };
}
