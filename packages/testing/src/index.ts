/**
 * Public surface of @world-harness/testing.
 *
 * Import this package from tests only. Nothing in production may depend on it — a test double that
 * ships into the runtime is how a simulation quietly becomes the product.
 */

export {
  fixedClock,
  clockFrom,
  FaultInjector,
  FakeRegionAdapter,
  FakeNodeTransport,
  syntheticObservation,
  syntheticApprovalPreview,
  type FakeOutcome,
  type RegionAdapterCall,
  type NodeCommand,
} from './fakes.js';
