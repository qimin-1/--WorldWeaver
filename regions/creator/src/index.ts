/**
 * Public surface of the region-creator (§22.1, §22.2, §49.15).
 *
 * The creator produces blueprints, manifests and sandbox reports. It cannot deploy: activation
 * moves a blueprint's status after a passed sandbox run, and the region package is data that an
 * operator's deploy step consumes.
 */

export {
  BLUEPRINT_STATUSES,
  REGION_KINDS,
  blueprintDocument,
  createBlueprint,
  findSimilar,
  listBlueprints,
  toView as toBlueprintView,
  transitionBlueprint,
  validateBlueprint,
  type BlueprintInput,
  type BlueprintStatus,
  type BlueprintView,
  type ProviderCandidate,
  type RegionKind,
  type SimilarityHit,
} from './blueprint.js';
export {
  MANIFEST_FORMAT,
  buildManifest,
  generatePackage,
  listPackages,
  manifestDigest,
  riskForCapability,
  toPackageView,
  type CapabilityBinding,
  type PackageView,
  type RegionPackageManifest,
} from './package.js';
export {
  latestSandboxReport,
  runSandbox,
  type CheckResult,
  type SandboxAdapter,
  type SandboxOutcome,
  type SandboxReport,
} from './sandbox.js';
export {
  activate,
  blueprintProgress,
  promoteToCanary,
  retire,
  type PromotionResult,
} from './activation.js';
export {
  UI_ACTIONS,
  UI_NODE_KINDS,
  UI_SEMANTIC_COMPONENTS,
  assertValidUiSpec,
  validateUiSpec,
  type UiNode,
  type UiNodeKind,
  type UiSpec,
  type UiDataBinding,
  type UiComponentAction,
  type UiRisk,
} from './ui-spec.js';
