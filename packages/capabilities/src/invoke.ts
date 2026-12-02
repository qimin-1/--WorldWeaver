/**
 * Tool gateway entry point (WH-SPEC-001 §11.2, §11.3).
 *
 * Composes the two halves — `tool-preflight.ts` (may this call happen?) and
 * `tool-execution.ts` (do it) — around the lease lifecycle. The composition is deliberately the
 * only thing in this file: the interesting decisions live in the halves, and the release path
 * lives in one `try/finally` so it cannot be forgotten.
 *
 * Two distinctions the spec insists on and this module preserves:
 *  - provider success is NOT business success; the result carries `providerStatus` and requires
 *    verification (§11.3, §4.4);
 *  - a timeout is NOT a failure; it becomes `result_unknown` and must be reconciled (§6.5).
 *
 * Layering (§17.1): no database handle appears here. Leases and operation persistence arrive
 * through `GatewayPorts`, so this pipeline runs against fakes in unit tests.
 */

import type { CapabilityDefinition } from './capability.js';
import type {
  CallContext,
  CallResult,
  GatewayOptions,
  GatewayPorts,
  LeaseHandleLike,
  ToolExecutor,
} from './gateway-types.js';
import { executeWithLease, takeLease } from './tool-execution.js';
import { preflight } from './tool-preflight.js';

/**
 * Run the full pipeline for one capability call.
 *
 * A failure at any step releases the lease (via `finally`) so a rejected call cannot strand a
 * resource, and the lease is taken only after preflight has passed — a call that will be refused
 * never blocks an exclusive resource even briefly.
 */
export async function invokeTool(
  ctx: CallContext,
  executor: ToolExecutor,
  ports: GatewayPorts,
  options: GatewayOptions,
): Promise<CallResult> {
  const capability = options.capability;

  const checked = await preflight(ctx, ports, options);
  if (checked.replay !== null) {
    // An idempotent replay: report the original operation, execute nothing.
    return checked.replay;
  }
  if (checked.operationId === null) {
    throw new Error('preflight returned neither a replay nor an operation id');
  }

  let lease: LeaseHandleLike | null = null;
  try {
    await ports.assertProviderHealthy(ctx);
    lease = await takeLease(ctx, ports, capability, options);
    return await executeWithLease(
      ctx,
      executor,
      ports,
      capability,
      checked.operationId,
      lease,
      checked.risk,
    );
  } finally {
    if (lease !== null) {
      // Always release, including on throw: a stranded exclusive lease would block the
      // resource until its TTL elapsed.
      await ports.leases.release(ctx.tenantId, lease.leaseId);
    }
  }
}

/**
 * Project the tools visible to a model for one presence session (filter #1, §11.2).
 *
 * Filter #2 is the pipeline above. Both are required: this one keeps the model from being
 * tempted, the other keeps it from succeeding if it tries anyway.
 */
export function visibleTools(
  allCapabilities: readonly CapabilityDefinition[],
  sessionCapabilities: readonly string[],
): readonly CapabilityDefinition[] {
  const allowed = new Set(sessionCapabilities);
  return allCapabilities.filter((capability) => allowed.has(capability.name));
}

/** Versioned dotted capability name check: `<domain>.<action>[.<sub>].v<number>`. */
export function isCapabilityName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const segments = value.split('.');
  if (segments.length < 3) return false;
  const version = segments[segments.length - 1];
  if (version === undefined || !/^v[0-9]+$/.test(version)) return false;
  return segments.slice(0, -1).every((segment) => /^[a-z][a-z0-9_]*$/.test(segment));
}
