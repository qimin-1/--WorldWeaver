/**
 * The high-risk action loop (§35.9 gate): prepare → approve → execute → verify.
 *
 * Structure of the transaction boundary is the important part:
 *
 *  - **Prepare** proposes an approval with a hash over the preview *and* the parameters.
 *  - **Execute** consumes the approval and one use of a SecretGrant inside one transaction, then
 *    re-derives the proposal hash from the live parameters. If anything changed since the user
 *    approved, nothing is consumed: the transaction aborts and the caller must propose again.
 *  - The provider call happens **after** that commit. That is deliberate: a side effect must not
 *    run inside a database transaction that might still fail, and it gives the loop its honest
 *    crash window — consumed authorisation, unknown outcome — which reconciliation exists for.
 *  - **Verify** is a separate principal (`assertIndependent`) producing structured checks, and
 *    the task only reaches `succeeded` when verification passes.
 *
 * Nothing here can reach a real payment or a real host: the providers are simulations that say
 * so on every receipt (§35.9).
 */

import { and, eq } from 'drizzle-orm';

import {
  APPROVAL_EVENTS,
  TASK_EVENTS,
  TOOL_EVENTS,
  newId,
  type EventSubject,
} from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';
import {
  ApprovalConsumeError,
  consumeApproval,
  proposeApproval,
  type ProposeApprovalInput,
} from '@world-harness/policies';
import {
  GrantRefusedError,
  consumeGrant,
  issueGrant,
  type ResolvedSecret,
  type SecretProvider,
} from '@world-harness/vault';
import { assertDispatchable, assertTaskTransition } from '@world-harness/tasks';
import {
  assertIndependent,
  assessVerification,
  buildCheck,
  type Evidence,
  type EvidenceGrade,
  type VerificationOutcome,
} from '@world-harness/verification';

import type { SimulationOutcome, SimulatedReceipt } from './types.js';
import type { SimulatedPaymentProvider } from './simulated-payment.js';
import type { SimulatedServiceRestartProvider } from './simulated-restart.js';

export type HighRiskCapability = 'payment.recharge.execute.v1' | 'server.service.restart.v1';

export interface LoopDeps {
  readonly db: Db;
  readonly payment: SimulatedPaymentProvider;
  readonly restart: SimulatedServiceRestartProvider;
  readonly nowMs: () => number;
  readonly secretProvider: SecretProvider;
}

export interface PrepareInput {
  readonly tenantId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly capability: HighRiskCapability;
  readonly targetService: string;
  /** Masked, user-facing description of exactly what will happen. */
  readonly preview: Record<string, unknown>;
  /** The actual arguments. Only their hash is stored. */
  readonly parameters: Record<string, unknown>;
  readonly requestedBy: string;
  readonly ttlMs?: number;
}

export const CAPABILITY_TARGETS: Readonly<Record<HighRiskCapability, string>> = {
  'payment.recharge.execute.v1': 'sim.payment',
  'server.service.restart.v1': 'sim.server',
};

/** Minimum evidence per capability: a payment needs an external receipt, a restart a repeatable check. */
export const REQUIRED_GRADE: Readonly<Record<HighRiskCapability, EvidenceGrade>> = {
  'payment.recharge.execute.v1': 'E4',
  'server.service.restart.v1': 'E3',
};

export async function prepareHighRiskAction(
  deps: LoopDeps,
  input: PrepareInput,
): Promise<{
  readonly approvalId: string;
  readonly proposalHash: string;
  readonly expiresAt: string;
}> {
  const nowMs = deps.nowMs();
  const proposal: ProposeApprovalInput = {
    tenantId: input.tenantId,
    taskId: input.taskId,
    attemptId: input.attemptId,
    capability: input.capability,
    risk: 'R3',
    preview: input.preview,
    parameters: input.parameters,
    policyVersion: 1,
    requestedBy: input.requestedBy,
    ttlMs: input.ttlMs ?? 10 * 60_000,
    nowMs,
  };

  return deps.db.transaction(async (tx) => proposeApproval(tx, proposal));
}

export interface ExecuteInput {
  readonly tenantId: string;
  readonly approvalId: string;
  readonly capability: HighRiskCapability;
  readonly parameters: Record<string, unknown>;
  /** The vault secret the grant may resolve. */
  readonly secretId: string;
  /** Who triggers execution (a system principal). */
  readonly executedBy: string;
  /** Who verifies. Must differ from `executedBy`. */
  readonly verifiedBy: string;
  readonly idempotencyKey?: string;
}

export type ExecuteResult =
  | {
      readonly status: 'succeeded';
      readonly receipt: SimulatedReceipt;
      readonly verification: VerificationOutcome;
      readonly grantId: string;
    }
  | { readonly status: 'refused'; readonly reason: string; readonly detail?: string }
  | {
      readonly status: 'failed';
      readonly code: string;
      readonly verification: VerificationOutcome;
    }
  | {
      readonly status: 'result_unknown';
      readonly externalId: string | null;
      readonly verification: VerificationOutcome;
    };

export async function executeHighRiskAction(
  deps: LoopDeps,
  input: ExecuteInput,
): Promise<ExecuteResult> {
  assertIndependent(input.executedBy, input.verifiedBy);

  const targetService = CAPABILITY_TARGETS[input.capability];
  const nowMs = deps.nowMs();
  const idempotencyKey = input.idempotencyKey ?? input.approvalId;

  // --- phase 1: authorisation becomes a one-shot technical grant -------------------------
  let phase1: {
    readonly taskId: string;
    readonly attemptId: string;
    readonly resolved: ResolvedSecret;
  };
  try {
    phase1 = await deps.db.transaction(async (tx) => {
      const consumed = await consumeApproval(tx, {
        tenantId: input.tenantId,
        approvalId: input.approvalId,
        capability: input.capability,
        parameters: input.parameters,
        nowMs,
      });

      // A task cancelled while its approval sat waiting must not start because the approval was
      // granted a moment later. Reading the row here aborts the whole transaction, so the
      // approval is not burned by a dispatch that will never happen.
      await assertDispatchable(tx, input.tenantId, consumed.taskId);

      const grant = await issueGrant(
        tx,
        { provider: deps.secretProvider },
        {
          tenantId: input.tenantId,
          secretId: input.secretId,
          taskId: consumed.taskId,
          attemptId: consumed.attemptId,
          capability: input.capability,
          targetService,
          maxUses: 1,
          ttlMs: 60_000,
          actorId: input.executedBy,
          nowMs,
        },
      );

      const resolved = await consumeGrant(
        tx,
        { provider: deps.secretProvider },
        {
          tenantId: input.tenantId,
          grantId: grant.grant_id,
          taskId: consumed.taskId,
          capability: input.capability,
          targetService,
          nowMs,
        },
      );

      await advanceTask(tx, {
        tenantId: input.tenantId,
        taskId: consumed.taskId,
        attemptId: consumed.attemptId,
        nowMs,
        path: ['queued', 'dispatching', 'running'],
      });

      await appendToolEvent(tx, {
        tenantId: input.tenantId,
        taskId: consumed.taskId,
        attemptId: consumed.attemptId,
        capability: input.capability,
        nowMs,
        type: TOOL_EVENTS.started,
        data: { target_service: targetService, grant_id: grant.grant_id },
        sensitivity: 'private',
      });

      return { taskId: consumed.taskId, attemptId: consumed.attemptId, resolved };
    });
  } catch (err) {
    if (err instanceof ApprovalConsumeError) {
      return { status: 'refused', reason: `approval_${err.reason}` };
    }
    if (err instanceof GrantRefusedError) {
      return { status: 'refused', reason: `grant_${err.refusal.toLowerCase()}` };
    }
    throw err;
  }

  // --- phase 2: the side effect, outside the transaction ---------------------------------
  const outcome = await invokeProvider(
    deps,
    input.capability,
    idempotencyKey,
    input.parameters,
    phase1.resolved,
  );

  // --- phase 3: verification and the task's fate -----------------------------------------
  const verification = await verify(deps, {
    taskId: phase1.taskId,
    attemptId: phase1.attemptId,
    capability: input.capability,
    outcome,
    parameters: input.parameters,
  });

  await deps.db.transaction(async (tx) => {
    // `result_unknown` is only reachable from running/waiting_tool — not from verifying — so an
    // unknown outcome skips the verification state entirely. Advancing through it would write a
    // state the machine forbids.
    const path =
      outcome.kind === 'unknown'
        ? (['result_unknown'] as const)
        : (['verifying', finalTaskStatus(outcome, verification)] as const);

    await advanceTask(tx, {
      tenantId: input.tenantId,
      taskId: phase1.taskId,
      attemptId: phase1.attemptId,
      nowMs: deps.nowMs(),
      path: [...path],
    });

    const eventType =
      outcome.kind === 'succeeded'
        ? TOOL_EVENTS.finished
        : outcome.kind === 'unknown'
          ? TOOL_EVENTS.resultUnknown
          : TOOL_EVENTS.failed;

    await appendToolEvent(tx, {
      tenantId: input.tenantId,
      taskId: phase1.taskId,
      attemptId: phase1.attemptId,
      capability: input.capability,
      nowMs: deps.nowMs(),
      type: eventType,
      data: {
        capability: input.capability,
        provider_status: outcome.kind,
        evidence: verification.highestGrade ?? 'E0',
        verification: verification.conclusion,
        checks: verification.checksPassed,
        // A receipt reference, never the material.
        ...(outcome.kind === 'succeeded' ? { receipt: outcome.receipt.externalId } : {}),
        ...(outcome.kind === 'unknown' ? { external_id: outcome.externalId ?? null } : {}),
        ...(outcome.kind === 'failed' ? { error_code: outcome.code } : {}),
      },
      sensitivity: 'private',
    });

    await appendToolEvent(tx, {
      tenantId: input.tenantId,
      taskId: phase1.taskId,
      attemptId: phase1.attemptId,
      capability: input.capability,
      nowMs: deps.nowMs(),
      type: TASK_EVENTS.verificationFinished,
      data: {
        conclusion: verification.conclusion,
        highest_grade: verification.highestGrade,
        checks_passed: verification.checksPassed,
        checks_failed: verification.checksFailed,
        reasons: verification.reasons,
      },
      sensitivity: 'internal',
    });
  });

  if (outcome.kind === 'succeeded') {
    return {
      status: 'succeeded',
      receipt: outcome.receipt,
      verification,
      grantId: phase1.resolved.grant.grant_id,
    };
  }
  if (outcome.kind === 'unknown') {
    return {
      status: 'result_unknown',
      externalId: outcome.externalId ?? null,
      verification,
    };
  }
  return { status: 'failed', code: outcome.code, verification };
}

async function invokeProvider(
  deps: LoopDeps,
  capability: HighRiskCapability,
  idempotencyKey: string,
  parameters: Record<string, unknown>,
  resolved: ResolvedSecret,
): Promise<SimulationOutcome> {
  if (capability === 'payment.recharge.execute.v1') {
    return deps.payment.charge({
      idempotencyKey,
      amountMinor: Number(parameters['amount_minor']),
      currency: String(parameters['currency']),
      target: String(parameters['target']),
      token: resolved.material,
    });
  }
  return deps.restart.restart({
    idempotencyKey,
    unit: String(parameters['unit']),
    environment: String(parameters['environment']),
    token: resolved.material,
  });
}

async function verify(
  deps: LoopDeps,
  input: {
    readonly taskId: string;
    readonly attemptId: string;
    readonly capability: HighRiskCapability;
    readonly outcome: SimulationOutcome;
    readonly parameters: Record<string, unknown>;
  },
): Promise<VerificationOutcome> {
  const requiredGrade = REQUIRED_GRADE[input.capability];
  const checks: ReturnType<typeof buildCheck>[] = [];
  const evidence: Evidence[] = [];

  if (input.outcome.kind === 'succeeded') {
    const receipt = input.outcome.receipt;
    evidence.push({
      grade: input.capability === 'payment.recharge.execute.v1' ? 'E4' : 'E3',
      source: `provider:${receipt.provider}`,
      ref: receipt.externalId,
      observedAt: receipt.at,
    });

    if (input.capability === 'payment.recharge.execute.v1') {
      checks.push(
        buildCheck({
          name: 'amount matches the approved amount',
          expected: String(input.parameters['amount_minor']),
          actual: String(receipt.detail['amount_minor']),
          evidenceRef: receipt.externalId,
        }),
      );
      checks.push(
        buildCheck({
          name: 'currency matches the approved currency',
          expected: String(input.parameters['currency']),
          actual: String(receipt.detail['currency']),
          evidenceRef: receipt.externalId,
        }),
      );
    } else {
      const health = await deps.restart.health(String(input.parameters['unit']));
      checks.push(
        buildCheck({
          name: 'restarted unit is the approved unit',
          expected: String(input.parameters['unit']),
          actual: String(receipt.detail['unit']),
          evidenceRef: receipt.externalId,
        }),
      );
      checks.push(
        buildCheck({
          name: 'unit reports healthy after restart',
          expected: 'healthy',
          actual: health.healthy ? 'healthy' : 'unhealthy',
          evidenceRef: `health:${health.unit}`,
        }),
      );
    }
  } else if (input.outcome.kind === 'failed') {
    // A provider refusal is a failed check, not an absence of checks: "nothing was verified" and
    // "the action demonstrably did not happen" are different facts.
    checks.push(
      buildCheck({
        name: 'provider accepted the action',
        expected: 'succeeded',
        actual: `failed:${input.outcome.code}`,
      }),
    );
  }

  return assessVerification({
    taskId: input.taskId,
    attemptId: input.attemptId,
    requiredGrade,
    evidence,
    checks,
  });
}

function finalTaskStatus(
  outcome: SimulationOutcome,
  verification: VerificationOutcome,
): 'succeeded' | 'failed' | 'result_unknown' {
  if (outcome.kind === 'unknown') return 'result_unknown';
  if (outcome.kind === 'failed') return 'failed';
  // Provider success is not business success (§11.3): a receipt that fails verification is not
  // a completed task.
  return verification.conclusion === 'passed' ? 'succeeded' : 'failed';
}

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

async function advanceTask(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly nowMs: number;
    readonly path: readonly string[];
  },
): Promise<void> {
  const [task] = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.id, input.taskId), eq(tables.tasks.tenantId, input.tenantId)))
    .for('update');

  if (task === undefined) throw new Error('task disappeared during execution');

  const store = new EventStore(tx);
  let status = task.status;
  const transitionTime = new Date(input.nowMs);

  for (const next of input.path) {
    if (status === next) continue;
    // The loop must not invent a state the task machine forbids (§30.6). This also turns a wrong
    // path into a loud failure instead of a silently stored impossible status.
    assertTaskTransition(
      status as Parameters<typeof assertTaskTransition>[0],
      next as Parameters<typeof assertTaskTransition>[0],
    );
    await tx
      .update(tables.tasks)
      .set({
        status: next,
        updatedAt: transitionTime,
        ...(next === 'running' ? { startedAt: transitionTime } : {}),
        ...(next === 'succeeded' || next === 'failed' || next === 'cancelled'
          ? { finishedAt: transitionTime }
          : {}),
      })
      .where(eq(tables.tasks.id, input.taskId));

    const eventType =
      next === 'queued'
        ? TASK_EVENTS.queued
        : next === 'dispatching'
          ? TASK_EVENTS.dispatched
          : next === 'running'
            ? TASK_EVENTS.started
            : next === 'verifying'
              ? TASK_EVENTS.verificationStarted
              : next === 'succeeded'
                ? TASK_EVENTS.completed
                : next === 'result_unknown'
                  ? TASK_EVENTS.resultUnknown
                  : next === 'failed'
                    ? TASK_EVENTS.failed
                    : TASK_EVENTS.progress;

    await store.append(
      {
        tenant_id: input.tenantId,
        occurred_at: transitionTime.toISOString(),
        received_at: transitionTime.toISOString(),
        source: { kind: 'system', id: 'high-risk-loop' },
        subject: { kind: 'task', id: input.taskId },
        task_id: input.taskId,
        attempt_id: input.attemptId,
        sensitivity: 'internal',
        event_type: eventType,
        data: { from: status, to: next },
      },
      newId(),
    );

    status = next;
  }

  // The attempt is the unit that reports a result; leaving it `running` after the task finished
  // would show a succeeded task with a permanently running attempt (§30.6).
  const attemptStatus = attemptStatusFor(status);
  if (attemptStatus !== null) {
    await tx
      .update(tables.taskAttempts)
      .set({ status: attemptStatus, finishedAt: transitionTime, updatedAt: transitionTime })
      .where(
        and(
          eq(tables.taskAttempts.id, input.attemptId),
          eq(tables.taskAttempts.tenantId, input.tenantId),
        ),
      );
  }
}

function attemptStatusFor(
  status: string,
): 'succeeded' | 'failed' | 'result_unknown' | 'cancelled' | null {
  switch (status) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'result_unknown':
      return 'result_unknown';
    case 'cancelled':
      return 'cancelled';
    default:
      return null;
  }
}

async function appendToolEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly capability: string;
    readonly nowMs: number;
    readonly type: string;
    readonly data: Record<string, unknown>;
    readonly sensitivity: 'internal' | 'private';
  },
): Promise<void> {
  const subject: EventSubject = { kind: 'task', id: input.taskId };
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'high-risk-loop' },
      subject,
      task_id: input.taskId,
      attempt_id: input.attemptId,
      sensitivity: input.sensitivity,
      event_type: input.type,
      data: { capability: input.capability, ...input.data },
    },
    newId(),
  );
}

/** Reconcile an unknown outcome by asking the provider, never by re-charging (§47.5). */
export async function reconcileHighRiskAction(
  deps: LoopDeps,
  input: { tenantId: string; taskId: string; attemptId: string; externalId: string },
): Promise<{ readonly status: 'settled' | 'still_unknown'; readonly conclusion: string }> {
  const outcome = await deps.payment.lookup(input.externalId);
  if (outcome.kind !== 'succeeded') return { status: 'still_unknown', conclusion: outcome.kind };

  await deps.db.transaction(async (tx) => {
    await advanceTask(tx, {
      tenantId: input.tenantId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      nowMs: deps.nowMs(),
      path: ['succeeded'],
    });
    await appendToolEvent(tx, {
      tenantId: input.tenantId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      capability: 'payment.recharge.execute.v1',
      nowMs: deps.nowMs(),
      type: TOOL_EVENTS.reconciled,
      data: { external_id: outcome.receipt.externalId, conclusion: 'succeeded' },
      sensitivity: 'private',
    });
  });

  return { status: 'settled', conclusion: 'succeeded' };
}

export { APPROVAL_EVENTS };
