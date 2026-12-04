/**
 * Public surface of @world-harness/region-coding.
 */

export {
  validateCodeTaskRequest,
  touchesProtected,
  FakeCodeProvider,
  type CodeTaskRequest,
  type CodeTaskState,
  type CodeTaskStatus,
  type CodeTaskProvider,
  type CodeChange,
  type FakeScriptStep,
} from './code-task.js';

export {
  CliCodeProvider,
  CLI_BINARIES,
  isCliBinary,
  argsFor,
  buildTaskPacket,
  parseCliOutput,
  type CliBinary,
  type CliProviderOptions,
  type LaunchRequest,
  type LaunchResult,
  type ProcessLauncher,
  type TaskPacket,
} from './cli-provider.js';

export {
  REGION_KINDS,
  LIFECYCLE_HOOKS,
  CODING_BUNDLE,
  validateBundleManifest,
  type RegionBundleManifest,
  type CapabilityDeclaration,
  type LifecycleHook,
  type RegionKind,
} from './bundle.js';

export type { ContractHarness } from './contract.js';

export {
  FilePiOperationStore,
  DatabasePiOperationStore,
  resolveCurrentPiTaskAttempt,
  PiCodeProvider,
  promptFor,
  sessionIdFor,
  type PiClient,
  type PiEvent,
  type PiOperation,
  type PiOperationStore,
  type PiProviderOptions,
  type PiSessionState,
} from './pi-provider.js';
export { OfficialPiClient, type OfficialPiClientOptions } from './pi-official.js';
export { JsonlFrameParser, piRpcArgs } from './pi-rpc.js';
export { PI_BUNDLE } from './pi-bundle.js';
