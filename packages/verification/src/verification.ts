/**
 * Evidence grades and independent verification (WH-SPEC-001 §13).
 *
 * The core rule this module enforces: **an agent saying "done" is not evidence**. The spec
 * grades evidence from E0 (self-report) to E4 (external receipt) and requires a task's policy to
 * state the minimum grade. So verification here is a structured comparison of required grade
 * against supplied evidence — never a judgement about how confident the text sounds.
 *
 * Independence (§13.3) is enforced structurally rather than by asking nicely:
 *  - the verifier must not be the executing agent;
 *  - a verifier may not modify the original evidence — it records checks against it, and a fix
 *    becomes a new task/attempt.
 *
 * The module is deliberately pure: it decides pass/fail from supplied evidence and check
 * results. Fetching evidence (querying a real service, running a test) belongs to adapters,
 * which is what keeps "the verifier asked the same system that reported success" a design
 * mistake you can spot in the wiring rather than a subtle bug.
 */

import { ProtocolError } from '@world-harness/protocol';

export const EVIDENCE_GRADES = ['E0', 'E1', 'E2', 'E3', 'E4'] as const;
export type EvidenceGrade = (typeof EVIDENCE_GRADES)[number];

export const EVIDENCE_RANK: Readonly<Record<EvidenceGrade, number>> = {
  E0: 0,
  E1: 1,
  E2: 2,
  E3: 3,
  E4: 4,
};

/**
 * What each grade actually means (§13.2), restated because the difference between E1 and E2 is
 * the difference between "the tool said OK" and "the world says OK".
 */
export const EVIDENCE_DESCRIPTION: Readonly<Record<EvidenceGrade, string>> = {
  E0: 'the agent reports success in text — never sufficient for a risky action',
  E1: 'a tool/provider receipt exists, but it may be mistaken',
  E2: 'independent state confirms the effect through a different channel',
  E3: 'a repeatable check (test, hash, replay) passes',
  E4: 'an external receipt exists (payment confirmation, published URL, signature)',
};

export interface Evidence {
  readonly grade: EvidenceGrade;
  /** Where it came from, e.g. `provider:receipt`, `node:query`, `test:sha256:...`. */
  readonly source: string;
  /** Reference the user can click later; never a secret (§43.8). */
  readonly ref: string;
  readonly observedAt: string;
}

/** One structured check item (§37.6: a prose conclusion is not a check). */
export interface VerificationCheck {
  readonly name: string;
  /** What the check expects, in a form a reader can compare with `actual`. */
  readonly expected: string;
  readonly actual: string;
  readonly passed: boolean;
  readonly evidenceRef?: string;
}

export type VerificationConclusion =
  'pending' | 'passed' | 'failed' | 'inconclusive' | 'not_required';

export interface VerificationRequest {
  readonly taskId: string;
  readonly attemptId: string;
  readonly requiredGrade: EvidenceGrade;
  readonly evidence: readonly Evidence[];
  readonly checks: readonly VerificationCheck[];
  /** Set when policy explicitly allows skipping verification (R0 read-only only). */
  readonly allowNotRequired?: boolean;
}

export interface VerificationOutcome {
  readonly conclusion: VerificationConclusion;
  readonly highestGrade: EvidenceGrade | null;
  readonly reasons: readonly string[];
  readonly checksPassed: number;
  readonly checksFailed: number;
}

/**
 * Decide a conclusion from evidence and checks.
 *
 * Rules, in order:
 *  1. `not_required` is only honoured when the policy allowed it — a caller cannot declare
 *     itself exempt;
 *  2. at least one check must exist, unless the request is `not_required`. A conclusion with no
 *     checks is `inconclusive`, because "verified" would then mean "someone looked at it";
 *  3. any failed check fails the verification regardless of evidence grade — a receipt for the
 *     wrong thing is not a pass;
 *  4. the highest evidence grade must meet the required grade, or the result is `inconclusive`
 *     (not `failed`): the work may be fine, but it has not been proven.
 */
export function assessVerification(request: VerificationRequest): VerificationOutcome {
  if (request.allowNotRequired === true) {
    return {
      conclusion: 'not_required',
      highestGrade: null,
      reasons: ['policy explicitly marks verification as not required for this task'],
      checksPassed: 0,
      checksFailed: 0,
    };
  }

  const reasons: string[] = [];
  const highest = highestEvidence(request.evidence);
  const passed = request.checks.filter((check) => check.passed).length;
  const failed = request.checks.length - passed;

  if (request.checks.length === 0) {
    reasons.push('no structured checks were supplied; a prose claim is not verification');
    return {
      conclusion: 'inconclusive',
      highestGrade: highest,
      reasons,
      checksPassed: 0,
      checksFailed: 0,
    };
  }

  if (failed > 0) {
    reasons.push(`${failed} of ${request.checks.length} checks did not pass`);
    for (const check of request.checks.filter((c) => !c.passed)) {
      reasons.push(`check "${check.name}" expected ${check.expected}, got ${check.actual}`);
    }
    return {
      conclusion: 'failed',
      highestGrade: highest,
      reasons,
      checksPassed: passed,
      checksFailed: failed,
    };
  }

  if (highest === null) {
    reasons.push('no evidence was supplied');
    return {
      conclusion: 'inconclusive',
      highestGrade: null,
      reasons,
      checksPassed: passed,
      checksFailed: failed,
    };
  }

  if (EVIDENCE_RANK[highest] < EVIDENCE_RANK[request.requiredGrade]) {
    reasons.push(
      `highest evidence is ${highest} but ${request.requiredGrade} is required (${EVIDENCE_DESCRIPTION[request.requiredGrade]})`,
    );
    return {
      conclusion: 'inconclusive',
      highestGrade: highest,
      reasons,
      checksPassed: passed,
      checksFailed: failed,
    };
  }

  reasons.push(`all ${passed} checks passed with ${highest} evidence`);
  return {
    conclusion: 'passed',
    highestGrade: highest,
    reasons,
    checksPassed: passed,
    checksFailed: failed,
  };
}

/** The strongest grade present, or null when there is no evidence at all. */
export function highestEvidence(evidence: readonly Evidence[]): EvidenceGrade | null {
  if (evidence.length === 0) return null;
  let best: EvidenceGrade = 'E0';
  for (const item of evidence) {
    if (EVIDENCE_RANK[item.grade] > EVIDENCE_RANK[best]) best = item.grade;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Independence (§13.3)
// ---------------------------------------------------------------------------

/**
 * Refuse a verifier that is the executor.
 *
 * Same-principal verification is not verification: the spec forbids an agent approving or
 * verifying its own work, and the check belongs here rather than in a prompt.
 */
export function assertIndependent(executorPrincipalId: string, verifierPrincipalId: string): void {
  if (executorPrincipalId === verifierPrincipalId) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'a verifier must not be the executor of the same task (§13.3)',
      { details: { principal_id: executorPrincipalId } },
    );
  }
}

/**
 * Refuse to let a verifier edit the evidence it is judging.
 *
 * Called by the verification path before it writes anything: if the request would modify an
 * original artifact or event, it is a fix, which must be a new task.
 */
export function assertVerifierReadOnly(changedRefs: readonly string[]): void {
  if (changedRefs.length > 0) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'a verifier may not modify the evidence it is judging; create a new task instead (§13.3)',
      { details: { changed_refs: changedRefs } },
    );
  }
}

/**
 * Build a structured check from a comparison, so callers cannot produce a "passed" check whose
 * expected and actual disagree.
 */
export function buildCheck(input: {
  readonly name: string;
  readonly expected: string;
  readonly actual: string;
  readonly evidenceRef?: string;
}): VerificationCheck {
  const passed = input.expected === input.actual;
  return {
    name: input.name,
    expected: input.expected,
    actual: input.actual,
    passed,
    ...(input.evidenceRef === undefined ? {} : { evidenceRef: input.evidenceRef }),
  };
}

/**
 * A check for "the service really is healthy", the shape the server-management region uses.
 *
 * Kept here rather than in the region so the comparison semantics are shared: `systemctl` saying
 * "active" is E1; an independent health probe is E2.
 */
export function buildHealthCheck(input: {
  readonly expectedState: string;
  readonly actualState: string;
  readonly evidenceRef: string;
  readonly independent: boolean;
}): { check: VerificationCheck; evidence: Evidence } {
  return {
    check: buildCheck({
      name: 'service_health',
      expected: input.expectedState,
      actual: input.actualState,
      evidenceRef: input.evidenceRef,
    }),
    evidence: {
      grade: input.independent ? 'E2' : 'E1',
      source: input.independent ? 'independent-health-probe' : 'provider-self-report',
      ref: input.evidenceRef,
      observedAt: new Date().toISOString(),
    },
  };
}
