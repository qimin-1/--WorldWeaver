/**
 * Public surface of @world-harness/agents.
 */

export {
  AGENT_ROLES,
  AGENT_STATUSES,
  canTransition,
  assertTransition,
  transitionPath,
  validateDefinition,
  INBOX_KINDS,
  classifyInboxMessage,
  type AgentRole,
  type AgentStatus,
  type AgentDefinitionPayload,
  type InboxKind,
  type InboxMessage,
} from './definition.js';

export {
  assembleContext,
  CHARS_PER_TOKEN_FLOOR,
  contextLimitsForWindow,
  DEFAULT_CONTEXT_LIMITS,
  type AssembleInput,
  type AssembledContext,
  type ContextLimits,
  type ContextProvenance,
  type MemoryCandidate,
  type ObservationCandidate,
  type KnowledgeCandidate,
  type ArtifactCandidate,
  type PendingApproval,
} from './context.js';

export {
  createInstance,
  sleepInstance,
  activateInstance,
  pauseInstance,
  resumeInstance,
  terminateInstance,
  recordHeartbeat,
  recordProgress,
  findStalledAgents,
  type AgentInstanceRow,
  type CreateInstanceInput,
  type EventAppender,
  type StalledAgent,
} from './instance.js';

export {
  createAgentDefinition,
  publishAgentDefinition,
  listAgentDefinitions,
  getAgentDefinition,
  type AgentDefinitionView,
  type CreateAgentDefinitionInput,
  type PublishAgentDefinitionInput,
} from './definition-admin.js';

export {
  readModelProfile,
  profileModel,
  activeModelProfile,
  switchModelProfile,
  type ModelProfileView,
  type ProfileModel,
  type ActiveProfile,
  type SwitchProfileInput,
  type SwitchProfileResult,
} from './profile.js';

export {
  AGENT_TRIGGERS,
  decidesModelCall,
  runTurnIfWarranted,
  type AgentTrigger,
  type TurnDeps,
  type TurnInput,
  type TurnOutcome,
} from './activity.js';

export {
  runAgentTurn,
  runTool,
  DEFAULT_TURN_LIMITS,
  type RuntimeDeps,
  type StepEvent,
  type StopReason,
  type ToolCallRecord,
  type ToolKit,
  type ToolRunResult,
  type TurnInputSource,
  type TurnLimits,
  type TurnResult,
  type TurnStatus,
} from './runtime.js';

export {
  roleGuidance,
  regionsYouMayEnterNote,
  conversationNote,
  BASE_TOOL_ENTER_REGION,
  BASE_TOOL_LEAVE_REGION,
  BASE_TOOL_CREATE_TASK,
  BASE_TOOL_LIST_TASKS,
  BASE_TOOL_NAMES,
  type RoleGuidance,
  type RegionEntry,
  type CapabilityEntry,
} from './guidance.js';

export {
  detectCrashedAgents,
  recoverCrashedAgent,
  type CrashedAgent,
  type RecoverInput,
  type RecoverResult,
} from './recovery.js';
