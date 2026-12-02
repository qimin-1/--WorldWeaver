/**
 * Public surface of @world-harness/agents.
 */

export {
  AGENT_ROLES,
  AGENT_STATUSES,
  canTransition,
  assertTransition,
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
  detectCrashedAgents,
  recoverCrashedAgent,
  type CrashedAgent,
  type RecoverInput,
  type RecoverResult,
} from './recovery.js';
