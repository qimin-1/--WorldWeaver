export {
  createReplicaSpec,
  listReplicaSpecs,
  reviewReplicaSafety,
  runReplicaSandbox,
  compareReplicaContract,
  independentlyVerifyReplica,
  approveReplica,
  canaryReplica,
  rollbackReplica,
  type ReplicaSpecInput,
  type ReplicaSpecView,
} from './lifecycle.js';
export {
  TEXT_SLUG_FIXTURES,
  generateTextSlugArtifacts,
  slugifyReference,
  slugifyReplica,
  type SlugInput,
} from './text-slug.js';
