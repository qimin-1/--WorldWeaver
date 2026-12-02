/**
 * Public surface of @world-harness/continuity (§35.13).
 *
 * Export/import, replay proof, node replacement and the isolation interface. Nothing here is a
 * backup product: database snapshots are handled by the deploy scripts, and this package covers the
 * pieces that must be verified by tests.
 */

export {
  BUNDLE_FORMAT,
  bundleChecksum,
  exportRegion,
  importRegion,
  verifyBundle,
  type BundleDeployment,
  type BundleKnowledge,
  type BundleRegion,
  type BundleVersion,
  type ImportResult,
  type RegionBundle,
} from './bundle.js';
export {
  pendingReconciliation,
  replayProjectionAndAssertReadOnly,
  snapshotFacts,
  type ReplayReport,
  type ReplaySnapshot,
} from './replay.js';
export { replaceNode, type ReplacementResult } from './node-replacement.js';
export {
  SimulatedIsolationProvider,
  UnconfiguredIsolationProvider,
  validateIsolationSpec,
  type IsolationHandle,
  type IsolationProvider,
  type IsolationReport,
  type IsolationSpec,
} from './isolation.js';
