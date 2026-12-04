/**
 * Approval read/decide access (WH-SPEC-001 §39.4).
 *
 * Operators may handle ordinary and scoped-write approvals (R0–R2). R3
 * production/high-impact actions require the owner role. R4 is not an
 * automatic approval path at all. Keeping this predicate independent of HTTP
 * lets list, detail, decide and revoke share exactly the same boundary.
 */

import { ProtocolError } from '@world-harness/protocol';

export type ApprovalRisk = 'R0' | 'R1' | 'R2' | 'R3' | 'R4';

export function canAccessApproval(role: string, risk: string): boolean {
  if (role === 'owner') return risk !== 'R4';
  if (role !== 'operator') return false;
  return risk === 'R0' || risk === 'R1' || risk === 'R2';
}

export function assertApprovalAccess(role: string, risk: string): void {
  if (!canAccessApproval(role, risk)) {
    throw new ProtocolError('PERMISSION_DENIED', 'this role cannot access the approval', {
      details: { role, risk },
    });
  }
}

/** R4 requires a strengthened manual flow rather than an ordinary API decision. */
export function assertApprovalDecisionAllowed(role: string, risk: string): void {
  assertApprovalAccess(role, risk);
}
