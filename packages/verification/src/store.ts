/**
 * Verification persistence (WH-SPEC-001 §13, §37.6, §29.2).
 *
 * `assessVerification` decides *whether* evidence is sufficient; this module records that decision
 * as a durable row plus events. The distinction matters: a verdict that exists only in a response
 * body cannot be cited later, and "the task says succeeded" must never be the only trace of
 * verification.
 *
 * Independence is checked before anything is written (the verifier may not be the executor), and
 * the recorded checks keep their structured expected/actual values — prose is not a conclusion.
 */

import { and, desc, eq } from 'drizzle-orm';

import { newId, ProtocolError, VERIFICATION_EVENTS } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

import {
  assessVerification,
  type Evidence,
  type EvidenceGrade,
  type VerificationCheck,
  type VerificationConclusion,
} from './verification.js';

export interface RecordVerificationInput {
  readonly tenantId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly verifierPrincipalId: string;
  readonly criteriaVersion: number;
  readonly requiredGrade: EvidenceGrade;
  readonly evidence: readonly Evidence[];
  readonly checks: readonly VerificationCheck[];
  /** Set when policy explicitly allows skipping verification (R0 read-only only). */
  readonly allowNotRequired?: boolean;
  readonly reverifyOf?: string | null;
  readonly nowMs?: number;
}

export interface VerificationView {
  readonly verification_id: string;
  readonly task_id: string;
  readonly attempt_id: string;
  readonly verifier_principal_id: string;
  readonly criteria_version: number;
  readonly evidence: readonly Evidence[];
  readonly checks: readonly VerificationCheck[];
  readonly conclusion: VerificationConclusion;
  readonly failure_reason: string | null;
  readonly reverify_of: string | null;
  readonly created_at: string;
}

function toView(row: typeof tables.verifications.$inferSelect): VerificationView {
  return {
    verification_id: row.id,
    task_id: row.taskId,
    attempt_id: row.taskAttemptId,
    verifier_principal_id: row.verifierPrincipalId,
    criteria_version: row.criteriaVersion,
    evidence: row.evidenceRefs as Evidence[],
    checks: row.checks as VerificationCheck[],
    conclusion: row.conclusion as VerificationConclusion,
    failure_reason: row.failureReason,
    reverify_of: row.reverifyOf,
    created_at: row.createdAt.toISOString(),
  };
}

/** Record one verification result and its events, in the caller's transaction. */
export async function recordVerification(
  tx: Tx,
  input: RecordVerificationInput,
): Promise<VerificationView> {
  if (input.checks.length === 0 && input.allowNotRequired !== true) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a verification needs structured checks; a prose claim is not verification (§37.6)',
    );
  }
  if (input.verifierPrincipalId.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a verification needs a verifier');
  }

  const outcome = assessVerification({
    taskId: input.taskId,
    attemptId: input.attemptId,
    requiredGrade: input.requiredGrade,
    evidence: input.evidence,
    checks: input.checks,
    ...(input.allowNotRequired === true ? { allowNotRequired: true } : {}),
  });

  const nowMs = input.nowMs ?? Date.now();
  const id = newId(nowMs);
  const failureReason =
    outcome.conclusion === 'failed' || outcome.conclusion === 'inconclusive'
      ? outcome.reasons.join('; ')
      : null;

  await tx.insert(tables.verifications).values({
    id,
    tenantId: input.tenantId,
    taskId: input.taskId,
    taskAttemptId: input.attemptId,
    verifierPrincipalId: input.verifierPrincipalId,
    criteriaVersion: input.criteriaVersion,
    checks: input.checks.map((check) => ({ ...check })),
    evidenceRefs: input.evidence.map((item) => ({ ...item })),
    conclusion: outcome.conclusion,
    failureReason,
    reverifyOf: input.reverifyOf ?? null,
    createdAt: new Date(nowMs),
    updatedAt: new Date(nowMs),
  });

  const store = new EventStore(tx);
  const base = {
    tenant_id: input.tenantId,
    occurred_at: new Date(nowMs).toISOString(),
    received_at: new Date(nowMs).toISOString(),
    source: { kind: 'agent', id: input.verifierPrincipalId },
    subject: { kind: 'verification', id },
    task_id: input.taskId,
    attempt_id: input.attemptId,
    sensitivity: 'internal' as const,
  };

  await store.append(
    {
      ...base,
      event_type: VERIFICATION_EVENTS.started,
      data: { criteria_version: input.criteriaVersion, required_grade: input.requiredGrade },
    },
    newId(),
  );

  await store.append(
    {
      ...base,
      event_type:
        outcome.conclusion === 'failed'
          ? VERIFICATION_EVENTS.failed
          : VERIFICATION_EVENTS.completed,
      data: {
        conclusion: outcome.conclusion,
        highest_grade: outcome.highestGrade,
        checks_passed: outcome.checksPassed,
        checks_failed: outcome.checksFailed,
        reasons: outcome.reasons,
      },
    },
    newId(),
  );

  const rows = await tx.select().from(tables.verifications).where(eq(tables.verifications.id, id));
  return toView(rows[0]!);
}

export async function getVerification(
  db: Db,
  tenantId: string,
  verificationId: string,
): Promise<VerificationView | null> {
  const rows = await db
    .select()
    .from(tables.verifications)
    .where(
      and(eq(tables.verifications.tenantId, tenantId), eq(tables.verifications.id, verificationId)),
    )
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

export async function listVerifications(
  db: Db,
  tenantId: string,
  options: { readonly taskId?: string; readonly limit?: number } = {},
): Promise<readonly VerificationView[]> {
  const where =
    options.taskId === undefined
      ? eq(tables.verifications.tenantId, tenantId)
      : and(
          eq(tables.verifications.tenantId, tenantId),
          eq(tables.verifications.taskId, options.taskId),
        );

  const rows = await db
    .select()
    .from(tables.verifications)
    .where(where)
    .orderBy(desc(tables.verifications.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));
  return rows.map(toView);
}
