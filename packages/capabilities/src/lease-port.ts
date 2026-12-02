/**
 * Database-backed implementation of the gateway's `LeasePort` (WH-SPEC-001 §10.5).
 *
 * This is the adapter that connects the pure pipeline to PostgreSQL. It exists as its own module
 * so the adapter is the only place that knows both the port shape and the lease functions — the
 * domain never imports persistence, and persistence never imports the pipeline.
 */

import type { Tx } from '@world-harness/events';

import type { LeasePort, ResourceBinding } from './gateway-types.js';
import { acquireLease, assertFencing, releaseLease } from './leases.js';

/** Build a `LeasePort` bound to a transaction. */
export function createLeasePort(tx: Tx): LeasePort {
  return {
    async acquire(input) {
      return acquireLease(tx, {
        tenantId: input.tenantId,
        presenceSessionId: input.presenceSessionId,
        taskAttemptId: input.taskAttemptId,
        capabilityId: input.capabilityId,
        resource: input.resource,
        mode: input.mode,
        ttlMs: input.ttlMs,
        nowMs: input.nowMs,
      });
    },

    async release(tenantId, leaseId) {
      await releaseLease(tx, tenantId, leaseId);
    },

    async assertFencing(tenantId, resourceKey, check, nowMs) {
      await assertFencing(tx, tenantId, resourceKey, check, nowMs);
    },
  };
}

/**
 * The same port for a shared call, where the resource key has no claim row.
 *
 * Unused today because every call acquires a lease, but kept as an explicit failure mode: a
 * caller that bypasses leasing should get a loud error rather than a silently unscoped call.
 */
export function assertBindingShape(binding: ResourceBinding): void {
  if (binding.capability.name.trim().length === 0) {
    throw new Error('resource binding requires a capability name');
  }
}
