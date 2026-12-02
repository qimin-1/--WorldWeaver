/**
 * Optimisation proposals and rollout (§49.18, §35.10).
 *
 * The gate for this region has four parts, and each is a refusal in code rather than a note in a
 * prompt:
 *
 *  1. **No self-approval.** The approver must differ from `raised_by` — the same rule as approvals.
 *  2. **No direct production change.** A proposal reaches production only through approved →
 *     canary → (100%) → applied; there is no function that jumps to applied.
 *  3. **Every proposal names a regression test.** A change without a test that would catch the
 *     recurrence is a guess, and the schema-backed validation refuses it.
 *  4. **Rollback is prepared, not improvised.** `rollback.steps` must be non-empty, and rolling
 *     back is always allowed from `approved`, `canary` or `applied`.
 *
 * The region never edits prompts, routing or policies itself: it produces a proposal that a human
 * approves, and an adapter applies it.
 */

import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError, newId, OPTIMIZATION_EVENTS } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

export const OPTIMIZATION_AREAS = [
  'prompt',
  'routing',
  'capacity',
  'knowledge',
  'verifier',
  'adapter',
] as const;

export const ROOT_CAUSES = [
  'data',
  'task_understanding',
  'prompt',
  'model_routing',
  'tool_defect',
  'knowledge_stale',
  'verification_missing',
  'capacity',
] as const;

export type OptimizationArea = (typeof OPTIMIZATION_AREAS)[number];
export type RootCause = (typeof ROOT_CAUSES)[number];

export interface RegressionTest {
  /** A stable name the runner can find. */
  readonly name: string;
  /** What it does, in one sentence a reviewer can check. */
  readonly description: string;
  /** The sample(s) that must reproduce the failure before the change. */
  readonly sample_task_ids: readonly string[];
}

export interface RollbackPlan {
  readonly steps: readonly string[];
  /** Who verified the rollback works. A plan nobody tried is not a rollback. */
  readonly verified_by: string;
}

export interface ProposalInput {
  readonly tenantId: string;
  readonly area: OptimizationArea;
  readonly title: string;
  readonly rootCause: RootCause;
  readonly summary: string;
  readonly evidence: {
    readonly metrics: Record<string, unknown>;
    readonly sample_task_ids: readonly string[];
    readonly feedback_ids?: readonly string[];
  };
  readonly proposedChange: Record<string, unknown>;
  readonly regressionTest: RegressionTest;
  readonly rollback: RollbackPlan;
  readonly raisedBy: string;
}

export interface ProposalView {
  readonly proposal_id: string;
  readonly area: string;
  readonly title: string;
  readonly root_cause: string;
  readonly summary: string;
  readonly evidence: Record<string, unknown>;
  readonly proposed_change: Record<string, unknown>;
  readonly regression_test: RegressionTest;
  readonly rollback: RollbackPlan;
  readonly status: string;
  readonly canary_percent: number;
  readonly raised_by: string | null;
  readonly approved_by: string | null;
  readonly created_at: string;
}

/** Optimisation facts (§38.6): the lifecycle is auditable and never self-approved. */
async function appendOptimizationEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly eventType: string;
    readonly proposalId: string;
    readonly data?: Record<string, unknown>;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date().toISOString(),
      received_at: new Date().toISOString(),
      source: { kind: 'system', id: 'optimisation-review' },
      subject: { kind: 'optimization_proposal', id: input.proposalId },
      sensitivity: 'internal',
      event_type: input.eventType,
      data: { proposal_id: input.proposalId, ...(input.data ?? {}) },
    },
    newId(),
  );
}

export async function proposeOptimization(tx: Tx, input: ProposalInput): Promise<ProposalView> {
  if (input.evidence.sample_task_ids.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'an optimisation needs at least one failing sample (§49.18)',
    );
  }
  if (input.regressionTest.name.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a regression test name is required');
  }
  if (input.regressionTest.sample_task_ids.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'the regression test needs a sample to replay');
  }
  if (input.rollback.steps.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a rollback plan is required');
  }
  if (input.rollback.verified_by.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'someone must have verified the rollback plan');
  }

  const [row] = await tx
    .insert(tables.optimizationProposals)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      area: input.area,
      title: input.title,
      rootCause: input.rootCause,
      summary: input.summary,
      evidence: input.evidence,
      proposedChange: input.proposedChange,
      regressionTest: input.regressionTest,
      rollback: input.rollback,
      status: 'proposed',
      raisedBy: input.raisedBy,
    })
    .returning();

  if (row === undefined) throw new Error('optimisation insert returned no row');
  await appendOptimizationEvent(tx, {
    tenantId: input.tenantId,
    eventType: OPTIMIZATION_EVENTS.proposed,
    proposalId: row.id,
    data: {
      area: input.area,
      root_cause: input.rootCause,
      samples: input.evidence.sample_task_ids.length,
      regression_test: input.regressionTest.name,
    },
  });
  return toView(row);
}

export async function listProposals(db: Db, tenantId: string): Promise<readonly ProposalView[]> {
  const rows = await db
    .select()
    .from(tables.optimizationProposals)
    .where(eq(tables.optimizationProposals.tenantId, tenantId))
    .orderBy(desc(tables.optimizationProposals.createdAt));
  return rows.map(toView);
}

async function load(tx: Tx, tenantId: string, proposalId: string) {
  const [row] = await tx
    .select()
    .from(tables.optimizationProposals)
    .where(
      and(
        eq(tables.optimizationProposals.id, proposalId),
        eq(tables.optimizationProposals.tenantId, tenantId),
      ),
    )
    .for('update');
  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such optimisation');
  return row;
}

export async function approveOptimization(
  tx: Tx,
  input: { tenantId: string; proposalId: string; approvedBy: string; nowMs: number },
): Promise<ProposalView> {
  const row = await load(tx, input.tenantId, input.proposalId);

  if (row.raisedBy !== null && row.raisedBy === input.approvedBy) {
    throw new ProtocolError('PERMISSION_DENIED', 'an optimisation cannot approve itself (§49.18)', {
      details: { raised_by: row.raisedBy },
    });
  }
  if (row.status !== 'proposed') {
    throw new ProtocolError('VALIDATION_FAILED', `proposal is ${row.status}`);
  }

  const [updated] = await tx
    .update(tables.optimizationProposals)
    .set({
      status: 'approved',
      approvedBy: input.approvedBy,
      approvedAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.optimizationProposals.id, row.id))
    .returning();

  await appendOptimizationEvent(tx, {
    tenantId: input.tenantId,
    eventType: OPTIMIZATION_EVENTS.approved,
    proposalId: row.id,
    data: { approved_by: input.approvedBy },
  });

  return toView(updated!);
}

/**
 * Move the canary percentage.
 *
 * Monotonic while rolling forward: 5 → 25 → 50 → 100. A decrease is a rollback, which has its own
 * function so the audit trail distinguishes "shrinking because it failed" from "tuning".
 */
export async function setCanary(
  tx: Tx,
  input: { tenantId: string; proposalId: string; percent: number; nowMs: number },
): Promise<ProposalView> {
  if (!Number.isInteger(input.percent) || input.percent <= 0 || input.percent > 100) {
    throw new ProtocolError('VALIDATION_FAILED', 'canary percent must be 1..100');
  }
  const row = await load(tx, input.tenantId, input.proposalId);

  if (row.status !== 'approved' && row.status !== 'canary') {
    throw new ProtocolError('VALIDATION_FAILED', `cannot roll out a proposal in ${row.status}`);
  }
  if (input.percent <= row.canaryPercent) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'canary only moves forward; use rollback to reduce exposure',
    );
  }

  const [updated] = await tx
    .update(tables.optimizationProposals)
    .set({ status: 'canary', canaryPercent: input.percent, updatedAt: new Date(input.nowMs) })
    .where(eq(tables.optimizationProposals.id, row.id))
    .returning();

  await appendOptimizationEvent(tx, {
    tenantId: input.tenantId,
    eventType: OPTIMIZATION_EVENTS.canaryStarted,
    proposalId: row.id,
    data: { percent: input.percent },
  });

  return toView(updated!);
}

/**
 * Mark a proposal applied.
 *
 * Only at 100% canary, so "fully applied" always has a period of full exposure behind it.
 */
export async function applyOptimization(
  tx: Tx,
  input: { tenantId: string; proposalId: string; nowMs: number },
): Promise<ProposalView> {
  const row = await load(tx, input.tenantId, input.proposalId);
  if (row.status !== 'canary' || row.canaryPercent < 100) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a proposal must reach 100% canary before it is applied',
    );
  }

  const [updated] = await tx
    .update(tables.optimizationProposals)
    .set({ status: 'applied', appliedAt: new Date(input.nowMs), updatedAt: new Date(input.nowMs) })
    .where(eq(tables.optimizationProposals.id, row.id))
    .returning();

  await appendOptimizationEvent(tx, {
    tenantId: input.tenantId,
    eventType: OPTIMIZATION_EVENTS.applied,
    proposalId: row.id,
    data: { canary_percent: row.canaryPercent },
  });

  return toView(updated!);
}

/** Rollback is allowed from any post-approval state, including applied. */
export async function rollbackOptimization(
  tx: Tx,
  input: { tenantId: string; proposalId: string; reason: string; nowMs: number },
): Promise<ProposalView> {
  const row = await load(tx, input.tenantId, input.proposalId);
  if (!['approved', 'canary', 'applied'].includes(row.status)) {
    throw new ProtocolError('VALIDATION_FAILED', `cannot roll back a proposal in ${row.status}`);
  }
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a rollback needs a reason');
  }

  const [updated] = await tx
    .update(tables.optimizationProposals)
    .set({
      status: 'rolled_back',
      canaryPercent: 0,
      rolledBackAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
      proposedChange: { ...(row.proposedChange as object), rollback_reason: input.reason },
    })
    .where(eq(tables.optimizationProposals.id, row.id))
    .returning();

  await appendOptimizationEvent(tx, {
    tenantId: input.tenantId,
    eventType: OPTIMIZATION_EVENTS.rolledBack,
    proposalId: row.id,
    data: { reason: input.reason },
  });

  return toView(updated!);
}

function toView(row: typeof tables.optimizationProposals.$inferSelect): ProposalView {
  return {
    proposal_id: row.id,
    area: row.area,
    title: row.title,
    root_cause: row.rootCause,
    summary: row.summary,
    evidence: row.evidence as Record<string, unknown>,
    proposed_change: row.proposedChange as Record<string, unknown>,
    regression_test: row.regressionTest as RegressionTest,
    rollback: row.rollback as RollbackPlan,
    status: row.status,
    canary_percent: row.canaryPercent,
    raised_by: row.raisedBy,
    approved_by: row.approvedBy,
    created_at: row.createdAt.toISOString(),
  };
}
