/**
 * Public surface of @world-harness/policies.
 */

export {
  ApprovalConsumeError,
  countOpenApprovals,
  consumeApproval,
  decideApproval,
  expireApprovals,
  proposalHashFor,
  proposeApproval,
  revokeApproval,
  type DecideApprovalInput,
  type ProposeApprovalInput,
  type ProposeApprovalResult,
} from './approval.js';

export {
  assertApprovalAccess,
  assertApprovalDecisionAllowed,
  canAccessApproval,
  type ApprovalRisk,
} from './approval-access.js';

export {
  summarizeContext,
  recordPolicyDecision,
  listPolicyDecisions,
  type PolicyDecisionInput,
  type PolicyDecisionView,
  type DecisionFilter,
} from './decisions.js';
