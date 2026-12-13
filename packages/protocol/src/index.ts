/**
 * Public surface of @world-harness/protocol.
 *
 * Everything the rest of the system may use lives here; internals stay private (§17.2).
 */

export { newId, isId, idTimestamp, isSlug, assertSlug, resetIdMonotonicState } from './id.js';

export {
  DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
  parseInstant,
  formatInstant,
  now,
  systemClock,
  FixedClock,
  assessClock,
  assessFreshness,
  expiresAt,
  type Instant,
  type Clock,
  type ClockSuspectReason,
  type ClockAssessment,
  type Freshness,
  type FreshnessVerdict,
} from './time.js';

export {
  ERROR_CODES,
  RETRY_POLICY,
  retryPolicyFor,
  isRetryable,
  ProtocolError,
  denied,
  toErrorEnvelope,
  pickCorrelation,
  type ErrorCode,
  type ErrorDetail,
  type ProtocolErrorPayload,
  type ErrorEnvelope,
  type RetryPolicy,
  type CorrelationIds,
} from './errors.js';

export {
  EVENT_SPEC_VERSION,
  SENSITIVITY_RANK,
  maxSensitivity,
  aggregateKeyOf,
  looksLikeEventType,
  AGENT_EVENTS,
  REGION_EVENTS,
  TASK_EVENTS,
  TOOL_EVENTS,
  APPROVAL_EVENTS,
  CONTROL_EVENTS,
  VAULT_EVENTS,
  NODE_EVENTS,
  MODEL_EVENTS,
  OBSERVATION_EVENTS,
  MEMORY_EVENTS,
  KNOWLEDGE_EVENTS,
  OPTIMIZATION_EVENTS,
  FEEDBACK_EVENTS,
  VERIFICATION_EVENTS,
  SCHEDULE_EVENTS,
  ALL_KNOWN_EVENT_TYPES,
  COMMANDS,
  type Sensitivity,
  type EventSource,
  type EventSubject,
  type EventIntegrity,
  type EventEnvelope,
  type AggregateKey,
  type RejectionData,
  type CommandName,
} from './events.js';

export {
  parsePage,
  nextCreatedAtCursor,
  type CreatedAtCursor,
  type PageRequest,
} from './pagination.js';
