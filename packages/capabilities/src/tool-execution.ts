/**
 * Tool gateway pipeline, part 2: lease + invocation (WH-SPEC-001 §10.5, §11.3, §11.5).
 *
 * The execution half does exactly four things, in this order, because each depends on the one
 * before it:
 *
 *  1. take a lease (every call, shared included — a shared lease is recorded but takes no
 *     exclusive claim);
 *  2. invoke the capability with a timeout, presenting the fencing check immediately before the
 *     side effect;
 *  3. persist the provider's operation id the moment it is known, so a crash can reconcile;
 *  4. release the lease, always.
 *
 * A timeout or transport failure is reported as `unknown`, never as `failed`: the side effect may
 * already have happened, and the spec forbids an automatic retry of an unknown write (§6.5).
 */

import {
  isExclusiveMode,
  requiredEvidenceFor,
  type CapabilityDefinition,
  type RiskLevel,
} from './capability.js';
import type {
  CallContext,
  CallResult,
  GatewayOptions,
  GatewayPorts,
  LeaseHandleLike,
  ProviderOutcome,
  ToolExecutor,
} from './gateway-types.js';
import { bindingFor } from './tool-preflight.js';

/**
 * Acquire the lease for a call.
 *
 * Called before execution so a saturated exclusive resource fails BEFORE a provider is
 * contacted — a rejected call must not have spent money or touched anything.
 */
export async function takeLease(
  ctx: CallContext,
  ports: GatewayPorts,
  capability: CapabilityDefinition,
  options: GatewayOptions,
): Promise<LeaseHandleLike> {
  const nowMs = options.nowMs ?? Date.now();
  const leaseMode = options.leaseMode ?? capability.lease_mode;

  return ports.leases.acquire({
    tenantId: ctx.tenantId,
    presenceSessionId: ctx.presenceSessionId,
    taskAttemptId: ctx.attemptId,
    capabilityId: ctx.capabilityId,
    resource: bindingFor(capability, ctx.args),
    mode: leaseMode,
    ttlMs: options.leaseTtlMs ?? 120_000,
    nowMs,
  });
}

/**
 * Invoke the capability and settle the operation.
 *
 * `preWriteCheck` is handed to the executor rather than run here: only the executor knows the
 * exact point at which it is about to perform the irreversible action, and the check is only
 * meaningful there.
 */
export async function executeWithLease(
  ctx: CallContext,
  executor: ToolExecutor,
  ports: GatewayPorts,
  capability: CapabilityDefinition,
  operationId: string,
  lease: LeaseHandleLike,
  risk: RiskLevel,
): Promise<CallResult> {
  const controller = new AbortController();
  const timeoutMs = capability.timeout_seconds * 1000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let outcome: ProviderOutcome;
  try {
    outcome = await executor.invokeCapability({
      capability,
      parameters: ctx.args,
      resourceKey: lease.resourceKey,
      preWriteCheck: async () => {
        if (isExclusiveMode(lease.mode)) {
          await ports.leases.assertFencing(
            ctx.tenantId,
            lease.resourceKey,
            { leaseId: lease.leaseId, fencingToken: lease.fencingToken },
            Date.now(),
          );
        }
      },
      signal: controller.signal,
    });
  } catch (err) {
    outcome = {
      kind: 'unknown',
      reason: err instanceof Error ? err.message : 'execution outcome could not be determined',
    };
  } finally {
    clearTimeout(timer);
  }

  if (outcome.kind !== 'failed' && outcome.externalOperationId !== undefined) {
    // Saved the moment it is known, so a crash can still reconcile (§11.5).
    await ports.recordProviderOperationId(operationId, outcome.externalOperationId);
  }

  await ports.settleOperation(operationId, outcome);

  if (outcome.kind === 'unknown') {
    await ports.appendEvent?.('tool.result_unknown', {
      operation_id: operationId,
      capability: capability.name,
      reason: outcome.reason,
    });
  }

  return {
    operationId,
    providerStatus: outcome.kind,
    output: outcome.kind === 'succeeded' ? outcome.output : null,
    ...(outcome.kind === 'failed' ? { errorCode: outcome.errorCode } : {}),
    evidenceRequired: requiredEvidenceFor(risk),
    // The spec forbids treating provider success as business success (§4.4, §11.3).
    verificationRequired: true,
    leaseId: lease.leaseId,
    externalOperationId:
      outcome.kind === 'succeeded' ? (outcome.externalOperationId ?? null) : null,
  };
}
