/**
 * Public surface of @world-harness/verification.
 */

export {
  EVIDENCE_GRADES,
  EVIDENCE_RANK,
  EVIDENCE_DESCRIPTION,
  assessVerification,
  highestEvidence,
  assertIndependent,
  assertVerifierReadOnly,
  buildCheck,
  buildHealthCheck,
  type EvidenceGrade,
  type Evidence,
  type VerificationCheck,
  type VerificationConclusion,
  type VerificationRequest,
  type VerificationOutcome,
} from './verification.js';

export {
  recordVerification,
  getVerification,
  listVerifications,
  type RecordVerificationInput,
  type VerificationView,
} from './store.js';
