/**
 * Approval lifecycle (WH-SPEC-001 §37.5, §30.3, §4.6).
 *
 * The property this module exists to guarantee: **the thing approved is the thing executed**.
 * That is enforced by hashing the proposal (capability + preview + parameters) and re-deriving
 * the hash at consumption time. If any parameter moved between approval and execution — a
 * different phone number, a different amount, a different service unit — the hash differs and
 * the execution is refused. A decision can also be consumed exactly once, because the row moves
 * to `consumed` under a lock and a second attempt sees no open approval.
 *
 * Lifecycle recorded here: proposed → previewed → requested (status `awaiting_user`) → approved
 * or rejected → consumed | expired | revoked.
 */

import { createHash } from 'node:crypto';

import { and, eq, lt, sql } from 'drizzle-orm';

import { APPROVAL_EVENTS, ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, canonicalJson, tables, type Tx } from '@world-harness/events';

import { recordPolicyDecision } from './decisions.js';

export interface ProposeApprovalInput {
  readonly tenantId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly capability: string;
  readonly risk: 'R0' | 'R1' | 'R2' | 'R3' | 'R4';
  /** What the user will see. Must already be masked (§43.8). */
  readonly preview: Record<string, unknown>;
  /** What will actually run. Never stored in clear; only its hash is kept. */
  readonly parameters: Record<string, unknown>;
  readonly policyVersion: number;
  readonly requestedBy: string;
  readonly ttlMs: number;
  readonly nowMs: number;
}

export interface ProposeApprovalResult {
  readonly approvalId: string;
  readonly proposalHash: string;
  readonly expiresAt: string;
}

/**
 * Hash of exactly what was proposed.
 *
 * `canonicalJson` sorts keys, so two equivalent parameter objects hash the same; anything else —
 * a changed value, an added field — changes the digest. The preview is included because the user
 * approved *that* rendering of the action.
 */
export function proposalHashFor(input: {
  readonly capability: string;
  readonly preview: Record<string, unknown>;
  readonly parameters: Record<string, unknown>;
}): string {
  const canonical = canonicalJson({
    capability: input.capability,
    preview: input.preview,
    parameters: input.parameters,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export async function proposeApproval(
  tx: Tx,
  input: ProposeApprovalInput,
): Promise<ProposeApprovalResult> {
  if (input.ttlMs <= 0)
    throw new ProtocolError('VALIDATION_FAILED', 'approval ttl must be positive');
  const proposalHash = proposalHashFor(input);
  const approvalId = newId();
  const expiresAt = new Date(input.nowMs + input.ttlMs);
  const store = new EventStore(tx);

  await tx.insert(tables.approvals).values({
    id: approvalId,
    tenantId: input.tenantId,
    taskId: input.taskId,
    taskAttemptId: input.attemptId,
    capabilityName: input.capability,
    risk: input.risk,
    proposalHash,
    preview: input.preview,
    policyVersion: input.policyVersion,
    status: 'previewed',
    requestedBy: input.requestedBy,
    expiresAt,
  });

  const base = {
    tenant_id: input.tenantId,
    occurred_at: new Date(input.nowMs).toISOString(),
    received_at: new Date(input.nowMs).toISOString(),
    source: { kind: 'agent', id: input.requestedBy },
    subject: { kind: 'approval', id: approvalId },
    task_id: input.taskId,
    attempt_id: input.attemptId,
    sensitivity: 'private' as const,
  };

  await store.append(
    {
      ...base,
      event_type: APPROVAL_EVENTS.proposed,
      data: { capability: input.capability, risk: input.risk },
    },
    newId(),
  );
  await store.append(
    {
      ...base,
      event_type: APPROVAL_EVENTS.previewed,
      data: { proposal_hash: proposalHash, preview: input.preview },
    },
    newId(),
  );

  await tx
    .update(tables.approvals)
    .set({ status: 'awaiting_user', updatedAt: new Date(input.nowMs) })
    .where(eq(tables.approvals.id, approvalId));

  await store.append(
    {
      ...base,
      event_type: APPROVAL_EVENTS.requested,
      data: { expires_at: expiresAt.toISOString() },
    },
    newId(),
  );

  await recordPolicyDecision(tx, {
    tenantId: input.tenantId,
    principalId: input.requestedBy,
    action: 'approval.request',
    resourceType: 'approval',
    resourceId: approvalId,
    contextSummary: {
      capability: input.capability,
      risk: input.risk,
      preview_keys: Object.keys(input.preview),
      proposal_hash: proposalHash,
    },
    policyVersion: input.policyVersion,
    decision: 'allow',
    reason: 'a human approval was requested for a high-risk action',
    occurredAt: new Date(input.nowMs).toISOString(),
  });

  return { approvalId, proposalHash, expiresAt: expiresAt.toISOString() };
}

export interface DecideApprovalInput {
  readonly tenantId: string;
  readonly approvalId: string;
  readonly decision: 'approve' | 'reject';
  readonly decidedBy: string;
  /** The hash the user was shown, echoed back by the client (§4.6). */
  readonly proposalHash?: string;
  readonly nowMs: number;
}

export async function decideApproval(
  tx: Tx,
  input: DecideApprovalInput,
): Promise<{ readonly status: 'approved' | 'rejected'; readonly taskId: string }> {
  const [row] = await tx
    .select()
    .from(tables.approvals)
    .where(
      and(eq(tables.approvals.id, input.approvalId), eq(tables.approvals.tenantId, input.tenantId)),
    )
    .for('update');

  if (row === undefined) {
    throw new ProtocolError('APPROVAL_MISSING', 'no such approval');
  }

  /** One place to record the decision, so every branch leaves the same audit shape. */
  const audit = async (decision: 'allow' | 'deny', reason: string): Promise<void> => {
    await recordPolicyDecision(tx, {
      tenantId: input.tenantId,
      principalId: input.decidedBy,
      action: 'approval.decide',
      resourceType: 'approval',
      resourceId: row.id,
      contextSummary: {
        capability: row.capabilityName,
        risk: row.risk,
        approval_status: row.status,
        proposal_hash: input.proposalHash ?? row.proposalHash,
      },
      policyVersion: row.policyVersion,
      decision,
      reason,
      occurredAt: new Date(input.nowMs).toISOString(),
    });
  };

  // The requester may never decide their own request (§13.3). This is checked before state so a
  // self-approval is refused even on an already-decided row.
  if (row.requestedBy === input.decidedBy) {
    await audit('deny', 'the requester cannot decide their own approval');
    throw new ProtocolError('PERMISSION_DENIED', 'the requester cannot decide their own approval');
  }

  if (input.proposalHash !== undefined && input.proposalHash !== row.proposalHash) {
    await audit('deny', 'the proposal hash changed since it was shown');
    throw new ProtocolError('APPROVAL_STALE', 'the proposal changed since it was shown', {
      details: { reason: 'hash_mismatch' },
    });
  }

  if (row.consumedAt !== null || row.status === 'consumed') {
    await audit('deny', 'the approval was already consumed');
    throw new ProtocolError('APPROVAL_STALE', 'this approval was already used', {
      details: { reason: 'already_consumed' },
    });
  }

  if (row.status !== 'awaiting_user') {
    await audit('deny', `the approval is not open (${row.status})`);
    throw new ProtocolError('APPROVAL_STALE', 'this approval is no longer open', {
      details: { reason: row.status },
    });
  }

  if (row.expiresAt.getTime() <= input.nowMs) {
    // Expiry is a fact, not a decision: record it before refusing.
    await tx
      .update(tables.approvals)
      .set({ status: 'expired', updatedAt: new Date(input.nowMs) })
      .where(eq(tables.approvals.id, row.id));
    await appendDecisionEvent(tx, row, APPROVAL_EVENTS.expired, {}, input.nowMs);
    await audit('deny', 'the approval expired before the decision');
    throw new ProtocolError('APPROVAL_STALE', 'this approval expired', {
      details: { reason: 'expired' },
    });
  }

  const status = input.decision === 'approve' ? 'approved' : 'rejected';

  await tx
    .update(tables.approvals)
    .set({
      status,
      decidedBy: input.decidedBy,
      decidedAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.approvals.id, row.id));

  await appendDecisionEvent(
    tx,
    row,
    input.decision === 'approve' ? APPROVAL_EVENTS.approved : APPROVAL_EVENTS.rejected,
    { decided_by: input.decidedBy, policy_version: row.policyVersion },
    input.nowMs,
  );

  await audit(
    'allow',
    `the approval was ${input.decision === 'approve' ? 'granted' : 'rejected'} by the decision maker`,
  );

  return { status, taskId: row.taskId };
}

export class ApprovalConsumeError extends Error {
  constructor(
    readonly reason: 'missing' | 'not_approved' | 'already_consumed' | 'expired' | 'changed',
  ) {
    super(reason);
    this.name = 'ApprovalConsumeError';
  }
}

/**
 * Consume an approved decision for a concrete action.
 *
 * The parameters handed in must hash to the stored proposal hash. Any change — including a field
 * the user never saw — means this is a different action and must be proposed again.
 */
export async function consumeApproval(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly approvalId: string;
    readonly capability: string;
    readonly parameters: Record<string, unknown>;
    readonly nowMs: number;
  },
): Promise<{ readonly taskId: string; readonly attemptId: string; readonly proposalHash: string }> {
  const [row] = await tx
    .select()
    .from(tables.approvals)
    .where(
      and(eq(tables.approvals.id, input.approvalId), eq(tables.approvals.tenantId, input.tenantId)),
    )
    .for('update');

  if (row === undefined) throw new ApprovalConsumeError('missing');
  if (row.consumedAt !== null || row.status === 'consumed') {
    throw new ApprovalConsumeError('already_consumed');
  }
  if (row.status !== 'approved') throw new ApprovalConsumeError('not_approved');
  if (row.expiresAt.getTime() <= input.nowMs) throw new ApprovalConsumeError('expired');

  // Recompute from the live parameters. Note the preview is taken from the stored row: the user
  // approved that rendering, and the executor cannot substitute a friendlier one.
  const recomputed = proposalHashFor({
    capability: input.capability,
    preview: row.preview as Record<string, unknown>,
    parameters: input.parameters,
  });
  if (recomputed !== row.proposalHash) throw new ApprovalConsumeError('changed');
  if (row.capabilityName !== input.capability) throw new ApprovalConsumeError('changed');

  await tx
    .update(tables.approvals)
    .set({
      status: 'consumed',
      consumedAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.approvals.id, row.id));

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'approvals' },
      subject: { kind: 'approval', id: row.id },
      task_id: row.taskId,
      attempt_id: row.taskAttemptId,
      sensitivity: 'private',
      event_type: APPROVAL_EVENTS.consumed,
      data: { proposal_hash: row.proposalHash, capability: row.capabilityName },
    },
    newId(),
  );

  return {
    taskId: row.taskId,
    attemptId: row.taskAttemptId,
    proposalHash: row.proposalHash,
  };
}

/** Revoke an open approval — e.g. the task was cancelled or the target went away. */
export async function revokeApproval(
  tx: Tx,
  input: { tenantId: string; approvalId: string; actorId: string; reason: string; nowMs: number },
): Promise<boolean> {
  const [row] = await tx
    .select()
    .from(tables.approvals)
    .where(
      and(eq(tables.approvals.id, input.approvalId), eq(tables.approvals.tenantId, input.tenantId)),
    )
    .for('update');

  if (row === undefined) return false;
  if (!['proposed', 'previewed', 'awaiting_user', 'approved'].includes(row.status)) return false;

  await tx
    .update(tables.approvals)
    .set({ status: 'revoked', revokeReason: input.reason, updatedAt: new Date(input.nowMs) })
    .where(eq(tables.approvals.id, row.id));

  await appendDecisionEvent(
    tx,
    row,
    APPROVAL_EVENTS.revoked,
    { reason: input.reason, actor: input.actorId },
    input.nowMs,
  );
  return true;
}

/** Mark expired approvals so the list does not grow stale rows (§30.3). */
export async function expireApprovals(
  tx: Tx,
  input: { tenantId: string; nowMs: number },
): Promise<readonly string[]> {
  const rows = await tx
    .select()
    .from(tables.approvals)
    .where(
      and(
        eq(tables.approvals.tenantId, input.tenantId),
        eq(tables.approvals.status, 'awaiting_user'),
        lt(tables.approvals.expiresAt, new Date(input.nowMs)),
      ),
    )
    .for('update');

  for (const row of rows) {
    await tx
      .update(tables.approvals)
      .set({ status: 'expired', updatedAt: new Date(input.nowMs) })
      .where(eq(tables.approvals.id, row.id));
    await appendDecisionEvent(tx, row, APPROVAL_EVENTS.expired, {}, input.nowMs);
  }

  return rows.map((row) => row.id);
}

async function appendDecisionEvent(
  tx: Tx,
  row: typeof tables.approvals.$inferSelect,
  eventType: string,
  data: Record<string, unknown>,
  nowMs: number,
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: row.tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'system', id: 'approvals' },
      subject: { kind: 'approval', id: row.id },
      task_id: row.taskId,
      attempt_id: row.taskAttemptId,
      sensitivity: 'private',
      event_type: eventType,
      data: { ...data, capability: row.capabilityName, risk: row.risk },
    },
    newId(),
  );
}

/** Count of open approvals, for the projection and the "is anything waiting?" banner. */
export async function countOpenApprovals(tx: Tx, tenantId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<string>`count(*)` })
    .from(tables.approvals)
    .where(
      and(eq(tables.approvals.tenantId, tenantId), eq(tables.approvals.status, 'awaiting_user')),
    );
  return Number(row?.count ?? 0);
}
