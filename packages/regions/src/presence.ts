/**
 * Region presence sessions (WH-SPEC-001 §10.3, §10.4, §37.4).
 *
 * A presence session is the *only* way an agent may use a region's tools. It is short-lived,
 * bound to one task and one region, and carries an explicit capability set and data scope —
 * this is what makes "离开或超时后权限自动失效" true rather than aspirational.
 *
 * Design points worth stating because they are easy to get subtly wrong:
 *
 *  - **Capacity is checked before creation, inside the same transaction as the insert.**
 *    Counting in a separate transaction would let two callers both pass the check and both
 *    create a session, exceeding the region's worker limit by one per race (§10.6).
 *  - **The session TTL is capped by policy and by the task's own deadline.** A session may
 *    never outlive the task that justifies it, or an agent could keep working after its task
 *    was cancelled.
 *  - **Closing a session does not cancel in-flight provider operations.** The spec is explicit
 *    that this needs reconciliation (§37.4 last paragraph); the session close only stops NEW
 *    calls.
 */

import { and, count, desc, eq, gt, lte, sql } from 'drizzle-orm';

import { newId, ProtocolError, REGION_EVENTS, type Sensitivity } from '@world-harness/protocol';
import { EventStore, tables, type Tx } from '@world-harness/events';

export interface RegionCapacity {
  readonly max_workers: number;
  readonly max_observers: number;
  readonly max_running_tasks: number;
  readonly max_queued_tasks: number;
  readonly per_agent_tasks: number;
  readonly session_ttl_seconds: number;
  readonly admission_timeout_seconds: number;
}

export const DEFAULT_CAPACITY: RegionCapacity = {
  max_workers: 2,
  max_observers: 10,
  max_running_tasks: 1,
  max_queued_tasks: 50,
  per_agent_tasks: 1,
  session_ttl_seconds: 900,
  admission_timeout_seconds: 30,
};

export type PresencePurpose = 'worker' | 'observer';

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Resolve the capacity a region actually advertises.
 *
 * The blueprint/deployment is the source of truth (§10.4 "必须允许按区域调整"); the caller's
 * fallback is only used for a region that has no running deployment yet. Unknown fields are
 * ignored rather than cast, so a malformed deployment cannot silently set a negative limit.
 */
export async function capacityForRegion(
  tx: Tx,
  tenantId: string,
  regionId: string,
  fallback: Partial<RegionCapacity> = {},
): Promise<RegionCapacity> {
  const rows = await tx
    .select({ capacity: tables.regionDeployments.capacity })
    .from(tables.regionDeployments)
    .where(
      and(
        eq(tables.regionDeployments.tenantId, tenantId),
        eq(tables.regionDeployments.regionId, regionId),
        eq(tables.regionDeployments.status, 'running'),
      ),
    )
    .orderBy(desc(tables.regionDeployments.startedAt))
    .limit(1);

  const declared =
    rows[0]?.capacity !== null && typeof rows[0]?.capacity === 'object'
      ? (rows[0].capacity as Record<string, unknown>)
      : {};

  const capacity: RegionCapacity = {
    max_workers:
      positiveInteger(declared['max_workers']) ??
      fallback.max_workers ??
      DEFAULT_CAPACITY.max_workers,
    max_observers:
      positiveInteger(declared['max_observers']) ??
      fallback.max_observers ??
      DEFAULT_CAPACITY.max_observers,
    max_running_tasks:
      positiveInteger(declared['max_running_tasks']) ??
      fallback.max_running_tasks ??
      DEFAULT_CAPACITY.max_running_tasks,
    max_queued_tasks:
      positiveInteger(declared['max_queued_tasks']) ??
      fallback.max_queued_tasks ??
      DEFAULT_CAPACITY.max_queued_tasks,
    per_agent_tasks:
      positiveInteger(declared['per_agent_tasks']) ??
      fallback.per_agent_tasks ??
      DEFAULT_CAPACITY.per_agent_tasks,
    session_ttl_seconds:
      positiveInteger(declared['session_ttl_seconds']) ??
      fallback.session_ttl_seconds ??
      DEFAULT_CAPACITY.session_ttl_seconds,
    admission_timeout_seconds:
      positiveInteger(declared['admission_timeout_seconds']) ??
      fallback.admission_timeout_seconds ??
      DEFAULT_CAPACITY.admission_timeout_seconds,
  };
  return capacity;
}

export interface EnterRegionInput {
  readonly tenantId: string;
  readonly regionId: string;
  readonly agentInstanceId: string;
  readonly taskId: string;
  readonly purpose: PresencePurpose;
  /** Capabilities the agent intends to use; must be a subset of the region's set. */
  readonly requestedCapabilities: readonly string[];
  /** Region-declared capability set. Anything not listed here is refused. */
  readonly regionCapabilities: readonly string[];
  readonly dataScope: Record<string, unknown>;
  readonly capacity?: Partial<RegionCapacity>;
  readonly policyVersion: number;
  /** Task deadline; the session may not outlive it. */
  readonly taskDeadlineMs?: number;
  /** Highest sensitivity this session may touch. */
  readonly maxSensitivity?: Sensitivity;
  readonly nowMs?: number;
}

export interface PresenceSession {
  readonly id: string;
  readonly regionId: string;
  readonly taskId: string;
  readonly agentInstanceId: string;
  readonly purpose: PresencePurpose;
  readonly allowedCapabilities: readonly string[];
  readonly dataScope: Record<string, unknown>;
  readonly expiresAt: string;
  readonly policyVersion: number;
}

interface PresenceEventContext {
  readonly tenantId: string;
  readonly regionId: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly agentInstanceId: string;
}

/**
 * Record the presence fact in the same transaction as the status change (§10.3 step 6,
 * §38.2). A session that exists only as a row is invisible to the archive and cannot be
 * replayed; the event is what makes "who entered when, and with which capabilities" auditable.
 */
async function appendPresenceEvent(
  tx: Tx,
  eventType: string,
  context: PresenceEventContext,
  data: Record<string, unknown>,
  nowMs: number,
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: context.tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'agent', id: context.agentInstanceId },
      subject: { kind: 'region', id: context.regionId },
      region_id: context.regionId,
      presence_session_id: context.sessionId,
      task_id: context.taskId,
      agent_instance_id: context.agentInstanceId,
      sensitivity: 'internal',
      event_type: eventType,
      data,
    },
    newId(nowMs),
  );
}

/**
 * Enter a region: policy preconditions, capacity check, session creation.
 *
 * The caller supplies the *already authorised* capability set; this function narrows it to
 * what the region declares. It does not decide whether the agent may hold those capabilities
 * — that is the policy engine's job before this is called (§10.3 step 2).
 */
export async function enterRegion(tx: Tx, input: EnterRegionInput): Promise<PresenceSession> {
  const capacity: RegionCapacity = { ...DEFAULT_CAPACITY, ...input.capacity };
  const nowMs = input.nowMs ?? Date.now();

  // --- 1. region must accept production work -------------------------------
  const regions = await tx
    .select({ actualState: tables.regions.actualState })
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .for('update');

  const region = regions[0];
  if (region === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `region ${input.regionId} does not exist`);
  }
  if (region.actualState !== 'active' && region.actualState !== 'degraded') {
    throw new ProtocolError(
      'REGION_NOT_ACTIVE',
      `region is ${region.actualState}; only active or degraded regions accept work`,
      { details: { region_id: input.regionId, state: region.actualState } },
    );
  }

  // --- 2. capabilities must be a subset of the region's declaration -------
  const declared = new Set(input.regionCapabilities);
  const unknown = input.requestedCapabilities.filter((name) => !declared.has(name));
  if (unknown.length > 0) {
    // Refuse the whole request rather than silently dropping the unknown ones: a caller that
    // asked for a capability it will not get must find out now, not when the tool is missing.
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'requested capabilities are not provided by this region',
      { details: { region_id: input.regionId, unknown } },
    );
  }
  if (input.requestedCapabilities.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a presence session with no capabilities is useless; request at least one',
    );
  }

  // --- 3. capacity, counted inside the same transaction --------------------
  await assertCapacity(tx, input.tenantId, input.regionId, capacity, input.purpose, nowMs);

  // --- 4. create the session ---------------------------------------------
  // A task deadline in the past means the task is already out of time: refuse rather than
  // granting a token-length session (which would look like success and then fail immediately).
  if (input.taskDeadlineMs !== undefined && input.taskDeadlineMs <= nowMs) {
    throw new ProtocolError('VALIDATION_FAILED', 'the task deadline has already passed', {
      details: { task_deadline_ms: input.taskDeadlineMs, now_ms: nowMs },
    });
  }

  const ttlMs = Math.min(
    capacity.session_ttl_seconds * 1000,
    input.taskDeadlineMs === undefined ? Number.POSITIVE_INFINITY : input.taskDeadlineMs - nowMs,
  );
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'no usable session lifetime remains');
  }

  const sessionId = newId(nowMs);
  const expiresAt = new Date(nowMs + ttlMs);

  await tx.insert(tables.presenceSessions).values({
    id: sessionId,
    tenantId: input.tenantId,
    agentInstanceId: input.agentInstanceId,
    taskId: input.taskId,
    regionId: input.regionId,
    purpose: input.purpose,
    status: 'active',
    allowedCapabilities: input.requestedCapabilities,
    dataScope: input.dataScope,
    policyVersion: input.policyVersion,
    expiresAt,
    closedAt: null,
    revocationReason: null,
    remainingBudgetMinor: null,
    createdAt: new Date(nowMs),
    updatedAt: new Date(nowMs),
  });

  await appendPresenceEvent(
    tx,
    REGION_EVENTS.entered,
    {
      tenantId: input.tenantId,
      regionId: input.regionId,
      sessionId,
      taskId: input.taskId,
      agentInstanceId: input.agentInstanceId,
    },
    {
      presence_session_id: sessionId,
      task_id: input.taskId,
      agent_instance_id: input.agentInstanceId,
      purpose: input.purpose,
      allowed_capabilities: input.requestedCapabilities,
      expires_at: expiresAt.toISOString(),
      policy_version: input.policyVersion,
    },
    nowMs,
  );

  return {
    id: sessionId,
    regionId: input.regionId,
    taskId: input.taskId,
    agentInstanceId: input.agentInstanceId,
    purpose: input.purpose,
    allowedCapabilities: input.requestedCapabilities,
    dataScope: input.dataScope,
    expiresAt: expiresAt.toISOString(),
    policyVersion: input.policyVersion,
  };
}

/**
 * Enforce the region's admission limits.
 *
 * Workers and observers are counted separately: an observer must not consume a worker slot
 * (§10.4 "只读观察者不占用独占写工具名额"). Sessions whose time has passed are excluded from
 * the count even if a sweeper has not marked them expired yet — otherwise an abandoned
 * session would block admissions until the next sweep.
 */
async function assertCapacity(
  tx: Tx,
  tenantId: string,
  regionId: string,
  capacity: RegionCapacity,
  purpose: PresencePurpose,
  nowMs: number,
): Promise<void> {
  const now = new Date(nowMs);

  const rows = await tx
    .select({ purpose: tables.presenceSessions.purpose, active: count() })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.regionId, regionId),
        eq(tables.presenceSessions.status, 'active'),
        // Expired sessions do not count, even before a sweeper touches them. The comparison
        // uses the supplied instant (not the database clock) so a replay or a test at simulated
        // time sees the same answer the real system would.
        gt(tables.presenceSessions.expiresAt, now),
      ),
    )
    .groupBy(tables.presenceSessions.purpose);

  const workers = Number(rows.find((row) => row.purpose === 'worker')?.active ?? 0);
  const observers = Number(rows.find((row) => row.purpose === 'observer')?.active ?? 0);

  if (purpose === 'worker' && workers >= capacity.max_workers) {
    throw new ProtocolError('REGION_CAPACITY_FULL', 'no worker slot is available in this region', {
      retryAfterMs: 2000,
      details: {
        region_id: regionId,
        workers,
        max_workers: capacity.max_workers,
        now: now.toISOString(),
      },
    });
  }
  if (purpose === 'observer' && observers >= capacity.max_observers) {
    throw new ProtocolError('REGION_CAPACITY_FULL', 'no observer slot is available', {
      retryAfterMs: 2000,
      details: { region_id: regionId, observers, max_observers: capacity.max_observers },
    });
  }
}

/**
 * Validate a session before a tool call.
 *
 * Called on EVERY tool invocation, not once at session start: the spec requires the gateway to
 * re-check status and expiry each time (§37.4), because a session can be revoked mid-task by
 * the user and a long-running task must notice.
 */
export async function assertSessionUsable(
  tx: Tx,
  tenantId: string,
  sessionId: string,
  capability: string,
  nowMs: number = Date.now(),
): Promise<{ regionId: string; taskId: string }> {
  const rows = await tx
    .select({
      status: tables.presenceSessions.status,
      expiresAt: tables.presenceSessions.expiresAt,
      allowedCapabilities: tables.presenceSessions.allowedCapabilities,
      regionId: tables.presenceSessions.regionId,
      taskId: tables.presenceSessions.taskId,
    })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.id, sessionId),
      ),
    )
    .limit(1);

  const session = rows[0];
  if (session === undefined) {
    throw new ProtocolError('PRESENCE_SESSION_EXPIRED', 'presence session does not exist', {
      details: { session_id: sessionId },
    });
  }
  if (session.status !== 'active') {
    throw new ProtocolError('PRESENCE_SESSION_EXPIRED', `presence session is ${session.status}`, {
      details: { session_id: sessionId, status: session.status },
    });
  }
  if (session.expiresAt.getTime() <= nowMs) {
    throw new ProtocolError('PRESENCE_SESSION_EXPIRED', 'presence session has expired', {
      details: { session_id: sessionId, expires_at: session.expiresAt.toISOString() },
    });
  }

  const allowed = session.allowedCapabilities as string[];
  if (!allowed.includes(capability)) {
    // This is the second filter of the double-filter rule (§11.2): the model may have been
    // shown a tool, but the session still decides whether it may run.
    throw new ProtocolError(
      'PERMISSION_DENIED',
      `capability ${capability} is not part of this presence session`,
      { details: { session_id: sessionId, capability, allowed } },
    );
  }

  return { regionId: session.regionId, taskId: session.taskId };
}

/**
 * Revoke a session immediately.
 *
 * Used by the user's stop control and by policy violations. Revocation is a status change, not
 * a delete: the audit trail must show the session existed and was revoked (§30.6).
 */
export async function revokeSession(
  tx: Tx,
  tenantId: string,
  sessionId: string,
  reason: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const rows = await tx
    .select({
      status: tables.presenceSessions.status,
      regionId: tables.presenceSessions.regionId,
      taskId: tables.presenceSessions.taskId,
      agentInstanceId: tables.presenceSessions.agentInstanceId,
    })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.id, sessionId),
      ),
    )
    .for('update');

  const session = rows[0];
  if (session === undefined || session.status !== 'active') return false;

  await tx
    .update(tables.presenceSessions)
    .set({
      status: 'revoked',
      closedAt: new Date(nowMs),
      revocationReason: reason,
      updatedAt: new Date(nowMs),
    })
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.id, sessionId),
      ),
    );

  await appendPresenceEvent(
    tx,
    REGION_EVENTS.sessionRevoked,
    {
      tenantId,
      regionId: session.regionId,
      sessionId,
      taskId: session.taskId,
      agentInstanceId: session.agentInstanceId,
    },
    { presence_session_id: sessionId, reason },
    nowMs,
  );

  return true;
}

/** Close a session normally (task finished). Idempotent. */
export async function closeSession(
  tx: Tx,
  tenantId: string,
  sessionId: string,
  nowMs: number = Date.now(),
): Promise<void> {
  const rows = await tx
    .select({
      status: tables.presenceSessions.status,
      regionId: tables.presenceSessions.regionId,
      taskId: tables.presenceSessions.taskId,
      agentInstanceId: tables.presenceSessions.agentInstanceId,
    })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.id, sessionId),
      ),
    )
    .for('update');

  const session = rows[0];
  if (session === undefined || session.status !== 'active') return;

  await tx
    .update(tables.presenceSessions)
    .set({ status: 'closed', closedAt: new Date(nowMs), updatedAt: new Date(nowMs) })
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.id, sessionId),
        eq(tables.presenceSessions.status, 'active'),
      ),
    );

  await appendPresenceEvent(
    tx,
    REGION_EVENTS.left,
    {
      tenantId,
      regionId: session.regionId,
      sessionId,
      taskId: session.taskId,
      agentInstanceId: session.agentInstanceId,
    },
    { presence_session_id: sessionId, reason: 'left' },
    nowMs,
  );
}

/**
 * Mark elapsed sessions expired.
 *
 * A sweeper, not a request-path check: leaving expiry to the next tool call would keep a
 * revoked-looking session "active" in listings and in capacity counts.
 */
export async function expireElapsedSessions(
  tx: Tx,
  tenantId: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const rows = await tx
    .update(tables.presenceSessions)
    .set({ status: 'expired', closedAt: new Date(nowMs), updatedAt: new Date(nowMs) })
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.status, 'active'),
        lte(tables.presenceSessions.expiresAt, new Date(nowMs)),
      ),
    )
    .returning({ id: tables.presenceSessions.id });

  return rows.length;
}

/**
 * Suspend every active session in a tenant for a global stop (§47.10).
 *
 * The global stop must stop new tool calls, not just new tasks. A session that stays `active`
 * would let an already-running agent keep calling tools after the user pressed stop.
 */
export async function suspendAllSessions(
  tx: Tx,
  tenantId: string,
  reason: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const rows = await tx
    .update(tables.presenceSessions)
    .set({ status: 'suspended', revocationReason: reason, updatedAt: new Date(nowMs) })
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.status, 'active'),
      ),
    )
    .returning({ id: tables.presenceSessions.id });
  return rows.length;
}

/**
 * Suspend every active session for a task (§30.4).
 *
 * Used when a running task is asked to stop: the session is not revoked yet (the in-flight call has
 * to finish or be stopped by the executor), but `assertSessionUsable` refuses anything that is not
 * `active`, so no new tool call can start from it.
 */
export async function suspendSessionsForTask(
  tx: Tx,
  tenantId: string,
  taskId: string,
  reason: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const rows = await tx
    .update(tables.presenceSessions)
    .set({ status: 'suspended', revocationReason: reason, updatedAt: new Date(nowMs) })
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.taskId, taskId),
        eq(tables.presenceSessions.status, 'active'),
      ),
    )
    .returning({ id: tables.presenceSessions.id });
  return rows.length;
}

/** Who is currently inside a region — powers the world map and the capacity panel. */
export async function sessionsInRegion(
  tx: Tx,
  tenantId: string,
  regionId: string,
  nowMs: number = Date.now(),
): Promise<readonly { sessionId: string; purpose: string; agentInstanceId: string }[]> {
  const rows = await tx
    .select({
      sessionId: tables.presenceSessions.id,
      purpose: tables.presenceSessions.purpose,
      agentInstanceId: tables.presenceSessions.agentInstanceId,
    })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.regionId, regionId),
        eq(tables.presenceSessions.status, 'active'),
        sql`${tables.presenceSessions.expiresAt} > ${new Date(nowMs)}`,
      ),
    );

  return rows;
}
