/**
 * Public surface of @world-harness/capabilities.
 */

export {
  RISK_LEVELS,
  RISK_RANK,
  RISK_DEFAULT_APPROVAL,
  LEASE_MODES,
  CAPABILITY_APPROVALS,
  UNKNOWN_RESULT_POLICIES,
  maxRisk,
  isExclusiveMode,
  validateCapability,
  renderResourceKey,
  effectiveRisk,
  defaultEscalation,
  requiredEvidenceFor,
  type RiskLevel,
  type LeaseMode,
  type CapabilityApproval,
  type UnknownResultPolicy,
  type CapabilityDefinition,
  type RiskEscalation,
} from './capability.js';

export {
  acquireLease,
  renewLease,
  releaseLease,
  assertFencing,
  leasesForAttempt,
  keyForCapability,
  type AcquireLeaseInput,
  type LeaseHandle,
  type FencingCheck,
  type ResourceBinding,
} from './leases.js';

export { createLeasePort, assertBindingShape } from './lease-port.js';

export { invokeTool, visibleTools, isCapabilityName } from './invoke.js';

export { preflight, bindingFor } from './tool-preflight.js';

export { takeLease, executeWithLease } from './tool-execution.js';

export {
  OPERATION_STAGES,
  canAdvanceOperation,
  beginOperation,
  advanceOperation,
  recordProviderOperationId,
  findOperation,
  getOperation,
  listOperations,
  reconcileOperation,
  countUnknownOperations,
  type OperationStage,
  type OperationView,
  type BeginOperationInput,
  type AdvanceOperationInput,
} from './operations.js';

export {
  listCapabilities,
  getCapability,
  capabilityByName,
  listProviders,
  listProviderBindings,
  type CapabilityView,
  type ProviderView,
  type ProviderBindingView,
} from './catalog.js';

export {
  createArgumentValidator,
  type ArgumentValidator,
  type ParameterSchema,
  type ParameterSchemas,
} from './tool-parameters.js';

export { registerCapability, seedBuiltinCapabilities, BUILTIN_CAPABILITIES } from './register.js';

export type {
  CallContext,
  CallResult,
  GatewayOptions,
  GatewayPorts,
  LeaseHandleLike,
  LeasePort,
  ProviderOutcome,
  ToolExecutor,
} from './gateway-types.js';

export type { SandboxAdapter, SandboxOutcome } from './sandbox-port.js';
