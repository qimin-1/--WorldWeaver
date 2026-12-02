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
