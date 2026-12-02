import { describe, expect, it } from 'vitest';

import {
  assessVerification,
  assertIndependent,
  assertVerifierReadOnly,
  buildCheck,
  buildHealthCheck,
  highestEvidence,
  type Evidence,
  type VerificationCheck,
} from './verification.js';

function evidence(grade: Evidence['grade'], ref = 'ref-1'): Evidence {
  return { grade, source: 'test', ref, observedAt: '2026-12-02T00:00:00Z' };
}

function check(passed: boolean, name = 'c1'): VerificationCheck {
  return { name, expected: 'a', actual: passed ? 'a' : 'b', passed };
}

describe('evidence grades (§13.2)', () => {
  it('ranks E0 below E4', () => {
    expect(highestEvidence([evidence('E0'), evidence('E2'), evidence('E1')])).toBe('E2');
    expect(highestEvidence([])).toBeNull();
  });

  it('explains what each grade means', () => {
    expect(highestEvidence([evidence('E4')])).toBe('E4');
  });
});

describe('assessVerification (§13.2, §37.6)', () => {
  const base = {
    taskId: 't1',
    attemptId: 'a1',
    checks: [check(true)],
  };

  it('passes when checks pass and evidence meets the requirement', () => {
    const outcome = assessVerification({
      ...base,
      requiredGrade: 'E2',
      evidence: [evidence('E2')],
    });
    expect(outcome.conclusion).toBe('passed');
    expect(outcome.checksPassed).toBe(1);
  });

  it('is inconclusive when evidence is below the required grade, NOT failed', () => {
    const outcome = assessVerification({
      ...base,
      requiredGrade: 'E2',
      evidence: [evidence('E1')],
    });
    // The work might be fine; it is simply unproven. Reporting "failed" would be a lie in the
    // other direction.
    expect(outcome.conclusion).toBe('inconclusive');
    expect(outcome.reasons.join(' ')).toMatch(/E2 is required/);
  });

  it('fails on a failed check even with strong evidence', () => {
    const outcome = assessVerification({
      ...base,
      checks: [check(true), check(false, 'health')],
      requiredGrade: 'E1',
      evidence: [evidence('E4')],
    });
    expect(outcome.conclusion).toBe('failed');
    expect(outcome.checksFailed).toBe(1);
  });

  it('is inconclusive when no checks were supplied (a prose claim is not verification)', () => {
    const outcome = assessVerification({
      ...base,
      checks: [],
      requiredGrade: 'E1',
      evidence: [evidence('E2')],
    });
    expect(outcome.conclusion).toBe('inconclusive');
    expect(outcome.reasons.join(' ')).toMatch(/no structured checks/);
  });

  it('is inconclusive when no evidence was supplied', () => {
    const outcome = assessVerification({
      ...base,
      requiredGrade: 'E1',
      evidence: [],
    });
    expect(outcome.conclusion).toBe('inconclusive');
    expect(outcome.highestGrade).toBeNull();
  });

  it('only returns not_required when the policy allowed it', () => {
    const allowed = assessVerification({
      ...base,
      checks: [],
      requiredGrade: 'E0',
      evidence: [],
      allowNotRequired: true,
    });
    expect(allowed.conclusion).toBe('not_required');

    // Without the flag, the same request must not be treated as exempt.
    const refused = assessVerification({ ...base, checks: [], requiredGrade: 'E0', evidence: [] });
    expect(refused.conclusion).not.toBe('not_required');
  });

  it('reports how many checks passed and failed', () => {
    const outcome = assessVerification({
      ...base,
      checks: [check(true, 'a'), check(true, 'b'), check(false, 'c')],
      requiredGrade: 'E0',
      evidence: [evidence('E0')],
    });
    expect(outcome.checksPassed).toBe(2);
    expect(outcome.checksFailed).toBe(1);
  });
});

describe('verifier independence (§13.3)', () => {
  it('refuses a verifier that is the executor', () => {
    expect(() => assertIndependent('agent-1', 'agent-1')).toThrow(/must not be the executor/);
  });

  it('allows a different principal', () => {
    expect(() => assertIndependent('agent-1', 'verifier-1')).not.toThrow();
  });

  it('refuses a verifier that would modify the evidence', () => {
    expect(() => assertVerifierReadOnly(['artifact:1'])).toThrow(/may not modify/);
    expect(() => assertVerifierReadOnly([])).not.toThrow();
  });
});

describe('check construction', () => {
  it('derives pass/fail from the comparison, not from the caller', () => {
    expect(buildCheck({ name: 'x', expected: 'a', actual: 'a' }).passed).toBe(true);
    expect(buildCheck({ name: 'x', expected: 'a', actual: 'b' }).passed).toBe(false);
  });

  it('attaches an evidence reference when given', () => {
    expect(
      buildCheck({ name: 'x', expected: 'a', actual: 'a', evidenceRef: 'ev-1' }).evidenceRef,
    ).toBe('ev-1');
  });

  it('grades a provider self-report as E1 and an independent probe as E2', () => {
    const selfReport = buildHealthCheck({
      expectedState: 'active',
      actualState: 'active',
      evidenceRef: 'ev-1',
      independent: false,
    });
    expect(selfReport.evidence.grade).toBe('E1');

    const independent = buildHealthCheck({
      expectedState: 'active',
      actualState: 'active',
      evidenceRef: 'ev-2',
      independent: true,
    });
    expect(independent.evidence.grade).toBe('E2');
    expect(independent.check.passed).toBe(true);
  });

  it('marks a health check failed when the state differs', () => {
    const result = buildHealthCheck({
      expectedState: 'active',
      actualState: 'failed',
      evidenceRef: 'ev-3',
      independent: true,
    });
    expect(result.check.passed).toBe(false);
  });
});
