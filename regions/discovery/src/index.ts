/**
 * Public surface of the project discovery region (§22.3, §49.14).
 *
 * Note the absence of any deployment or install function: the region can read public material and
 * write a proposal. Everything else requires the region-creator's own approval pipeline.
 */

export {
  DISCOVERY_DIMENSIONS,
  ScoringError,
  scoreCandidate,
  weakestDimension,
  type CandidateScore,
  type DimensionAssessment,
  type DimensionContribution,
  type DimensionKey,
} from './scoring.js';
export {
  DISCOVERY_CAPABILITIES,
  approveProposal,
  assertDiscoveryCapability,
  createProposal,
  listProposals,
  rejectProposal,
  validateRepoUrl,
  type ApprovalHandoff,
  type DiscoveryCapability,
  type ProposalInput,
  type ProposalView,
} from './proposal.js';
export {
  saveDiscoveryQuery,
  listDiscoveryQueries,
  getDiscoveryQuery,
  type DiscoveryQueryInput,
  type DiscoveryQueryView,
} from './query.js';
export {
  PublicRepositoryReader,
  type RepositoryReader,
  type RepositorySnapshot,
} from './repository-reader.js';
export {
  evaluateRepository,
  listDiscoveryCandidates,
  searchDiscoveryQuery,
  searchAndEvaluateDiscoveryQuery,
  type DiscoveryCandidateView,
} from './evaluate.js';
export {
  PublicProjectSearcher,
  repositoryUrl,
  type ProjectSearcher,
  type ProjectSearchHit,
  type DiscoverySource,
} from './project-search.js';
export {
  assertRepositoryEvidence,
  candidatesFromNews,
  type DiscoveryCandidate,
  type NewsLikeItem,
} from './news-candidate.js';
