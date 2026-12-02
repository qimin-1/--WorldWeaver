/**
 * Public surface of the review & optimisation region (§13.4, §49.18).
 *
 * The region can read facts, collect metrics, record user feedback and write proposals. It cannot
 * edit prompts, routing, policies or evidence, and it cannot approve its own work.
 */

export {
  FEEDBACK_KINDS,
  claimFeedback,
  listFeedback,
  principalKind,
  recordFeedback,
  type FeedbackInput,
  type FeedbackKind,
  type FeedbackView,
} from './feedback.js';
export { collectMetrics, type MetricsSnapshot } from './metrics.js';
export {
  OPTIMIZATION_AREAS,
  ROOT_CAUSES,
  applyOptimization,
  approveOptimization,
  listProposals,
  proposeOptimization,
  rollbackOptimization,
  setCanary,
  type OptimizationArea,
  type ProposalInput,
  type ProposalView,
  type RegressionTest,
  type RollbackPlan,
  type RootCause,
} from './proposal.js';
