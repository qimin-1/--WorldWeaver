/**
 * Tool leases (WH-SPEC-001 §10.5, §30.6).
 *
 * A lease is the system's answer to "who may act on this resource right now". Four modes,
 * but only two behaviours matter for correctness:
 *
 *  - **shared / limited**: many holders, no resource claim. Concurrency is bounded by the
 *    region's capacity, not by the lease.
 *  - **exclusive / resource_exclusive**: at most ONE holder per resource, enforced by a
 *    primary key on `(tenant_id, resource_key)` in `exclusive_lease_claims`. The database
 *    decides the winner; application "check then insert" would race (§40.2).
 *
 * **Fencing tokens** are the second half of the guarantee. Holding the claim while alive is
 * not enough: a holder whose lease expired, then came back, must not be able to write with
 * stale authority. Every token is monotonically increasing per tenant, and the executor
 * presents it; a token older than the resource's current claim is rejected (§30.6 last
 * invariant).
 *
 * Expiry is not deletion. An expired lease keeps its row (status `expired`) so the audit
 * trail shows the lease existed, and the claim row is removed so a new holder can take over.
 */

import { and, eq, sql } from 'drizzle-orm';

import { newId, ProtocolError } from '@world-harness/protocol';
import type { Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

import {
  isExclusiveMode,
  renderResourceKey,
  type CapabilityDefinition,
  type LeaseMode,
} from './capability.js';

/**
 * How the resource a lease protects is identified.
 *
 * The capability plus the call arguments; the key is derived HERE rather than by the caller, so
 * there is exactly one site that defines the key format. A capability without a template gets a
 * literal scoped to itself.
 */
export interface ResourceBinding {
  readonly capability: CapabilityDefinition;
  readonly args: Record<string, unknown>;
}

export interface AcquireLeaseInput {
  readonly tenantId: string;
  readonly presenceSessionId: string;
  readonly taskAttemptId: string;
  readonly capabilityId: string;
  readonly resource: ResourceBinding;
  readonly mode: LeaseMode;
  /** Lease lifetime; must be renewed before this elapses (§10.5). */
  readonly ttlMs: number;
  /** Monotonic clock injection for tests. */
  readonly nowMs?: number;
}

export interface LeaseHandle {
  readonly leaseId: string;
  readonly fencingToken: number;
  readonly expiresAt: string;
  readonly mode: LeaseMode;
  readonly resourceKey: string;
}

/** Derive the concrete key a claim row stores. */
export function keyForCapability(resource: ResourceBinding): string {
  const template = resource.capability.resource_key_template;
  if (template === undefined) {
    return ['capability', resource.capability.name].join(':');
  }
  return renderResourceKey(template, resource.args);
}

/**
 * Allocate the next fencing token for a tenant.
 *
 * Single-statement upsert: `ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value`.
 * Atomic without an explicit lock, and the counter never decreases — which is what makes a
 * token comparable across holders.
 */
async function nextFencingToken(tx: Tx, tenantId: string): Promise<number> {
  const rows = await tx
    .insert(tables.fencingCounters)
    .values({ tenantId, value: 1, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: tables.fencingCounters.tenantId,
      set: { value: sql`${tables.fencingCounters.value} + 1`, updatedAt: new Date() },
    })
    .returning({ value: tables.fencingCounters.value });

  const token = rows[0]?.value;
  if (token === undefined) {
    throw new ProtocolError('INTERNAL', 'failed to allocate a fencing token');
  }
  return Number(token);
}

/**
 * Acquire a lease.
 *
 * For exclusive modes the claim insert happens BEFORE the lease row is written, so a losing
 * racer gets a clean conflict instead of a half-written lease. The unique violation is
 * translated into `TOOL_LEASE_CONFLICT`, which the spec maps to "queue" (§42) rather than a
 * hard failure — the caller should wait, not give up.
 */
export async function acquireLease(tx: Tx, input: AcquireLeaseInput): Promise<LeaseHandle> {
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'lease ttl must be a positive number of ms');
  }

  const nowMs = input.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const expiresAt = new Date(nowMs + input.ttlMs);
  const leaseId = newId(nowMs);

  // Resolve the resource identity once; every later use refers to this value.
  const resourceKey = keyForCapability(input.resource);

  // Any expired lease for this resource must release its claim before a new holder may take
  // over. Doing it here (rather than only in a background sweeper) means acquisition is
  // self-healing: a crashed process cannot block a resource indefinitely.
  await releaseExpiredClaims(tx, input.tenantId, resourceKey, nowMs);

  if (isExclusiveMode(input.mode)) {
    try {
      await tx.insert(tables.exclusiveLeaseClaims).values({
        tenantId: input.tenantId,
        resourceKey,
        leaseId,
        fencingToken: 0, // replaced below once the real token is known
        createdAt: now,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ProtocolError(
          'TOOL_LEASE_CONFLICT',
          `resource ${resourceKey} is held by another task`,
          {
            retryAfterMs: 5000,
            details: { resource_key: resourceKey, mode: input.mode },
          },
        );
      }
      throw err;
    }
  }

  const fencingToken = await nextFencingToken(tx, input.tenantId);

  await tx.insert(tables.toolLeases).values({
    id: leaseId,
    tenantId: input.tenantId,
    presenceSessionId: input.presenceSessionId,
    taskAttemptId: input.taskAttemptId,
    capabilityId: input.capabilityId,
    resourceKey,
    mode: input.mode,
    fencingToken,
    status: 'held',
    acquiredAt: now,
    expiresAt,
    lastRenewedAt: now,
    releasedAt: null,
    createdAt: now,
  });

  if (isExclusiveMode(input.mode)) {
    // Stamp the real token onto the claim so `assertFencing` can compare it.
    await tx
      .update(tables.exclusiveLeaseClaims)
      .set({ fencingToken })
      .where(
        and(
          eq(tables.exclusiveLeaseClaims.tenantId, input.tenantId),
          eq(tables.exclusiveLeaseClaims.resourceKey, resourceKey),
        ),
      );
  }

  return {
    leaseId,
    fencingToken,
    expiresAt: expiresAt.toISOString(),
    mode: input.mode,
    resourceKey,
  };
}

/**
 * Release every claim whose lease has expired.
 *
 * Runs inside the acquisition transaction, which means two concurrent acquirers serialise on
 * the same claim row rather than both sweeping and both inserting.
 */
async function releaseExpiredClaims(
  tx: Tx,
  tenantId: string,
  resourceKey: string,
  nowMs: number,
): Promise<void> {
  const claim = await tx
    .select({ leaseId: tables.exclusiveLeaseClaims.leaseId })
    .from(tables.exclusiveLeaseClaims)
    .where(
      and(
        eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
        eq(tables.exclusiveLeaseClaims.resourceKey, resourceKey),
      ),
    )
    .limit(1);

  const leaseId = claim[0]?.leaseId;
  if (leaseId === undefined) return;

  const lease = await tx
    .select({ expiresAt: tables.toolLeases.expiresAt, status: tables.toolLeases.status })
    .from(tables.toolLeases)
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, leaseId)))
    .limit(1);

  const row = lease[0];
  if (row === undefined) {
    // Dangling claim: the lease row is gone. Remove the claim so the resource is usable.
    await tx
      .delete(tables.exclusiveLeaseClaims)
      .where(
        and(
          eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
          eq(tables.exclusiveLeaseClaims.resourceKey, resourceKey),
        ),
      );
    return;
  }

  const expired = row.expiresAt.getTime() <= nowMs || row.status === 'released';
  if (!expired) return;

  await tx
    .update(tables.toolLeases)
    .set({
      status: row.status === 'released' ? 'released' : 'expired',
      releasedAt: new Date(nowMs),
    })
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, leaseId)));

  await tx
    .delete(tables.exclusiveLeaseClaims)
    .where(
      and(
        eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
        eq(tables.exclusiveLeaseClaims.resourceKey, resourceKey),
      ),
    );
}

/**
 * Renew a lease.
 *
 * Refuses when the lease has already expired or been superseded. The spec is explicit that a
 * holder whose renewal fails must not continue performing new side effects (§10.5) — this
 * throw is what the executor acts on.
 */
export async function renewLease(
  tx: Tx,
  tenantId: string,
  leaseId: string,
  fencingToken: number,
  ttlMs: number,
  nowMs: number = Date.now(),
): Promise<LeaseHandle> {
  const rows = await tx
    .select()
    .from(tables.toolLeases)
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, leaseId)))
    .for('update');

  const lease = rows[0];
  if (lease === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'lease does not exist', { details: { leaseId } });
  }
  if (lease.fencingToken !== fencingToken) {
    throw new ProtocolError('TOOL_LEASE_CONFLICT', 'fencing token does not match the lease', {
      details: { leaseId, presented: fencingToken, current: lease.fencingToken },
    });
  }
  if (lease.status !== 'held') {
    throw new ProtocolError('TOOL_LEASE_CONFLICT', `lease is ${lease.status}, not held`, {
      details: { leaseId, status: lease.status },
    });
  }
  if (lease.expiresAt.getTime() <= nowMs) {
    throw new ProtocolError('TOOL_LEASE_CONFLICT', 'lease already expired; stop side effects', {
      details: { leaseId, expires_at: lease.expiresAt.toISOString() },
    });
  }

  const expiresAt = new Date(nowMs + ttlMs);
  await tx
    .update(tables.toolLeases)
    .set({ expiresAt, lastRenewedAt: new Date(nowMs) })
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, leaseId)));

  return {
    leaseId,
    fencingToken,
    expiresAt: expiresAt.toISOString(),
    mode: lease.mode as LeaseMode,
    resourceKey: lease.resourceKey,
  };
}

/** Release a lease deliberately. Idempotent: releasing twice is not an error. */
export async function releaseLease(
  tx: Tx,
  tenantId: string,
  leaseId: string,
  nowMs: number = Date.now(),
): Promise<void> {
  const rows = await tx
    .select()
    .from(tables.toolLeases)
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, leaseId)))
    .for('update');

  const lease = rows[0];
  if (lease === undefined) return;
  if (lease.status === 'released') return;

  await tx
    .update(tables.toolLeases)
    .set({ status: 'released', releasedAt: new Date(nowMs) })
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, leaseId)));

  if (isExclusiveMode(lease.mode as LeaseMode)) {
    await tx
      .delete(tables.exclusiveLeaseClaims)
      .where(
        and(
          eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
          eq(tables.exclusiveLeaseClaims.leaseId, leaseId),
        ),
      );
  }
}

export interface FencingCheck {
  readonly leaseId: string;
  readonly fencingToken: number;
}

/**
 * Refuse a write from a holder whose token is no longer current.
 *
 * This is the last line of the "resurrected holder" defence (§30.6). The executor calls it
 * immediately before performing a side effect, not once at the start of the call: a lease can
 * expire during a long tool invocation.
 */
export async function assertFencing(
  tx: Tx,
  tenantId: string,
  resourceKey: string,
  presented: FencingCheck,
  nowMs: number = Date.now(),
): Promise<void> {
  const claims = await tx
    .select({
      leaseId: tables.exclusiveLeaseClaims.leaseId,
      fencingToken: tables.exclusiveLeaseClaims.fencingToken,
    })
    .from(tables.exclusiveLeaseClaims)
    .where(
      and(
        eq(tables.exclusiveLeaseClaims.tenantId, tenantId),
        eq(tables.exclusiveLeaseClaims.resourceKey, resourceKey),
      ),
    )
    .limit(1);

  const claim = claims[0];
  if (claim === undefined) {
    throw new ProtocolError(
      'TOOL_LEASE_CONFLICT',
      'no current holder for this resource; the lease was released or expired',
      { details: { resource_key: resourceKey, lease_id: presented.leaseId } },
    );
  }
  if (claim.leaseId !== presented.leaseId || claim.fencingToken !== presented.fencingToken) {
    throw new ProtocolError(
      'TOOL_LEASE_CONFLICT',
      'a newer holder owns this resource; refusing the stale write',
      {
        details: {
          resource_key: resourceKey,
          presented_lease: presented.leaseId,
          current_lease: claim.leaseId,
          presented_token: presented.fencingToken,
          current_token: claim.fencingToken,
        },
      },
    );
  }

  // Even with a matching token, an expired lease must not authorise a NEW side effect.
  const leases = await tx
    .select({ expiresAt: tables.toolLeases.expiresAt, status: tables.toolLeases.status })
    .from(tables.toolLeases)
    .where(and(eq(tables.toolLeases.tenantId, tenantId), eq(tables.toolLeases.id, claim.leaseId)))
    .limit(1);

  const lease = leases[0];
  if (lease === undefined || lease.status !== 'held' || lease.expiresAt.getTime() <= nowMs) {
    throw new ProtocolError(
      'TOOL_LEASE_CONFLICT',
      'the lease has expired; stop performing side effects and reconcile',
      { details: { lease_id: claim.leaseId, reason: 'expired' } },
    );
  }
}

/** All leases currently held by one attempt — used for cleanup on failure (§32.6). */
export async function leasesForAttempt(
  tx: Tx,
  tenantId: string,
  attemptId: string,
): Promise<readonly { leaseId: string; resourceKey: string; mode: LeaseMode }[]> {
  const rows = await tx
    .select({
      leaseId: tables.toolLeases.id,
      resourceKey: tables.toolLeases.resourceKey,
      mode: tables.toolLeases.mode,
    })
    .from(tables.toolLeases)
    .where(
      and(
        eq(tables.toolLeases.tenantId, tenantId),
        eq(tables.toolLeases.taskAttemptId, attemptId),
        eq(tables.toolLeases.status, 'held'),
      ),
    );

  return rows.map((row) => ({
    leaseId: row.leaseId,
    resourceKey: row.resourceKey,
    mode: row.mode as LeaseMode,
  }));
}

/**
 * Detect a PostgreSQL unique violation anywhere in the error chain.
 *
 * Drizzle wraps driver errors (`DrizzleQueryError`), so the SQLSTATE lives on `cause`, not on
 * the thrown object. Checking only the top level made a real conflict surface as an opaque
 * 500 instead of `TOOL_LEASE_CONFLICT` — which is exactly the kind of failure that lets two
 * holders both believe they own a resource. Walk the chain.
 */
function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'object' && 'code' in current) {
      const code = (current as { code?: unknown }).code;
      if (code === '23505') return true;
    }
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}
