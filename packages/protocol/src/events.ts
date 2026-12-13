/**
 * Event envelope (WH-SPEC-001 §7.2) and the command/event distinction (§7.1).
 *
 * Commands say "please do X" and may be rejected; events say "X happened" and are
 * immutable. Every event is written to the archive with this envelope and validated
 * against its own versioned JSON Schema (`data` is schema-validated per event_type).
 */

import type { ErrorDetail } from './errors.js';

/** Current envelope contract version (§6.4: protocol uses major.minor). */
export const EVENT_SPEC_VERSION = '1.0';

export type Sensitivity = 'public' | 'internal' | 'private' | 'sensitive' | 'secret';

/** Sensitivity ordering: a lower level may never carry a higher-level payload (§51.1). */
export const SENSITIVITY_RANK: Readonly<Record<Sensitivity, number>> = {
  public: 0,
  internal: 1,
  private: 2,
  sensitive: 3,
  secret: 4,
};

export function maxSensitivity(a: Sensitivity, b: Sensitivity): Sensitivity {
  return SENSITIVITY_RANK[a] >= SENSITIVITY_RANK[b] ? a : b;
}

/** Source descriptor: what produced the event (§7.2 `source`). */
export interface EventSource {
  /** `agent` | `region` | `node` | `system` | `user` — kept open for provider additions. */
  readonly kind: string;
  readonly id: string;
  readonly node_id?: string;
}

/** Subject descriptor: what the event is about (§7.2 `subject`). */
export interface EventSubject {
  /** e.g. `task`, `region`, `agent_instance`, `tool_lease`. */
  readonly kind: string;
  readonly id: string;
}

export interface EventIntegrity {
  /** Hash of the previous event in the same aggregate chain (hash chain, §23.8). */
  readonly previous_hash: string;
  /** Hash of this event's canonical payload. */
  readonly hash: string;
}

/**
 * The immutable event envelope. Field names mirror the spec JSON verbatim so that
 * external consumers reading the spec can validate against this type directly.
 */
export interface EventEnvelope<TData = unknown> {
  readonly spec_version: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly event_version: number;
  readonly tenant_id: string;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly source: EventSource;
  readonly subject: EventSubject;
  readonly principal_id?: string;
  readonly agent_instance_id?: string;
  readonly region_id?: string;
  readonly presence_session_id?: string;
  readonly task_id?: string;
  readonly attempt_id?: string;
  readonly trace_id?: string;
  readonly correlation_id?: string;
  readonly causation_id?: string;
  readonly idempotency_key?: string;
  readonly sensitivity: Sensitivity;
  readonly data: TData;
  readonly integrity?: EventIntegrity;
  /** Monotonic per-aggregate sequence, assigned at write time (§7.5). */
  readonly sequence?: number;
}

/** Aggregate identity used for sequencing and hash chaining (§7.5, §18.3). */
export interface AggregateKey {
  readonly aggregate_type: string;
  readonly aggregate_id: string;
}

export function aggregateKeyOf(event: Pick<EventEnvelope, 'subject'>): AggregateKey {
  return { aggregate_type: event.subject.kind, aggregate_id: event.subject.id };
}

/**
 * A rejection is itself a fact that must be archived (§7.1: "拒绝也应形成事件或审计记录").
 * This is the payload shape for `*.rejected` events so the shape never drifts.
 */
export interface RejectionData {
  readonly rejected_command: string;
  readonly code: string;
  readonly message: string;
  readonly policy_version?: number;
  readonly details?: ErrorDetail;
}

/** Well-known event types (§38). Kept as constants so producers cannot typo silently. */
export const AGENT_EVENTS = {
  /** A draft exists but is not referenceable by instances until it is published (§39.1). */
  definitionCreated: 'agent.definition_created',
  definitionPublished: 'agent.definition_published',
  instanceCreated: 'agent.instance_created',
  activated: 'agent.activated',
  heartbeat: 'agent.heartbeat',
  statusChanged: 'agent.status_changed',
  /** The engine changed, the identity did not (§8.1/§9.2; acceptance AG-01). */
  profileSwitched: 'agent.profile_switched',
  /** A stale heartbeat was treated as a crash; the instance must be recovered or archived. */
  crashed: 'agent.crashed',
  messageReceived: 'agent.message_received',
  inboxClaimed: 'agent.inbox_claimed',
  sleeping: 'agent.sleeping',
  paused: 'agent.paused',
  terminated: 'agent.terminated',
} as const;

export const REGION_EVENTS = {
  proposed: 'region.proposed',
  blueprintPublished: 'region.blueprint_published',
  provisioning: 'region.provisioning',
  testing: 'region.testing',
  active: 'region.active',
  degraded: 'region.degraded',
  paused: 'region.paused',
  enterRequested: 'region.enter_requested',
  entered: 'region.entered',
  enterRejected: 'region.enter_rejected',
  left: 'region.left',
  sessionRevoked: 'region.session_revoked',
  /** A cancel request suspended the session; no new tool call may start from it. */
  sessionSuspended: 'region.session_suspended',
  /** Work stopped arriving; the region is finishing or reconciling what is in flight. */
  drainStarted: 'region.drain_started',
  migrationStarted: 'region.migration_started',
  migrationRequested: 'region.migration_requested',
  migrationStageChanged: 'region.migration_stage_changed',
  migrationCompleted: 'region.migration_completed',
  migrationFailed: 'region.migration_failed',
  migrationRolledBack: 'region.migration_rolled_back',
  migrationCancelled: 'region.migration_cancelled',
  versionActivated: 'region.version_activated',
  retired: 'region.retired',
} as const;

export const TASK_EVENTS = {
  proposed: 'task.proposed',
  approved: 'task.approved',
  queued: 'task.queued',
  dispatched: 'task.dispatched',
  started: 'task.started',
  progress: 'task.progress',
  waitingInput: 'task.waiting_input',
  retryScheduled: 'task.retry_scheduled',
  cancelRequested: 'task.cancel_requested',
  cancelled: 'task.cancelled',
  /** Some subtasks achieved their goal and some did not — the payload lists which (§12.2). */
  partiallySucceeded: 'task.partially_succeeded',
  completed: 'task.completed',
  failed: 'task.failed',
  verificationStarted: 'task.verification_started',
  verificationFinished: 'task.verification_finished',
  resultUnknown: 'task.result_unknown',
} as const;

export const TOOL_EVENTS = {
  requested: 'tool.requested',
  rejected: 'tool.rejected',
  leaseWaiting: 'tool.lease_waiting',
  leaseAcquired: 'tool.lease_acquired',
  started: 'tool.started',
  progress: 'tool.progress',
  finished: 'tool.finished',
  failed: 'tool.failed',
  resultUnknown: 'tool.result_unknown',
  reconciled: 'tool.reconciled',
  leaseReleased: 'tool.lease_released',
} as const;

export const APPROVAL_EVENTS = {
  proposed: 'approval.proposed',
  previewed: 'approval.previewed',
  requested: 'approval.requested',
  approved: 'approval.approved',
  rejected: 'approval.rejected',
  expired: 'approval.expired',
  revoked: 'approval.revoked',
  consumed: 'approval.consumed',
} as const;

export const CONTROL_EVENTS = {
  globalPaused: 'control.global_paused',
  globalResumed: 'control.global_resumed',
  regionPaused: 'control.region_paused',
  agentPaused: 'control.agent_paused',
  taskCancelRequested: 'control.task_cancel_requested',
  nodeRevoked: 'control.node_revoked',
  secretRotated: 'control.secret_rotated',
  layoutChanged: 'control.layout_changed',
} as const;

/**
 * Vault events (§38.4): authorisation, use, rotation, revocation and anomalies are recorded —
 * the material never is. Every payload here is metadata and references.
 */
export const VAULT_EVENTS = {
  created: 'secret.created',
  granted: 'secret.granted',
  used: 'secret.used',
  rotated: 'secret.rotated',
  revoked: 'secret.revoked',
  grantDenied: 'secret.grant_denied',
} as const;

/**
 * Node events (§21.4): an offline agent buffers facts locally and replays them on reconnect. The
 * centre records each with a client sequence so a duplicate is idempotent and a lost range is an
 * explicit gap rather than a silent partial history.
 */
export const NODE_EVENTS = {
  enrolled: 'node.enrolled',
  heartbeat: 'node.heartbeat',
  offline: 'node.offline',
  commandResult: 'node.command_result',
  buffered: 'node.event_buffered',
  gapDetected: 'node.event_gap',
  reconnected: 'node.reconnected',
} as const;

/**
 * Model-gateway events (§38.4): preparation, start, stream end, failure, cancellation, retry
 * and usage are facts. The payload never carries the assembled prompt or the completion body —
 * it carries references and counters, so an audit can reconstruct costs without re-reading
 * private context.
 */
export const MODEL_EVENTS = {
  requestPrepared: 'model.request_prepared',
  requestStarted: 'model.request_started',
  streamFinished: 'model.stream_finished',
  requestFailed: 'model.request_failed',
  requestCancelled: 'model.request_cancelled',
  requestRetried: 'model.request_retried',
  usageRecorded: 'model.usage_recorded',
} as const;

/**
 * Perception events (§38.5): receipt, dedupe, twin update, staleness and candidate creation.
 * A duplicate delivery is itself a fact (`observation.deduplicated`) because silent dedupe hides
 * a broken connector.
 */
export const OBSERVATION_EVENTS = {
  received: 'observation.received',
  deduplicated: 'observation.deduplicated',
  twinUpdated: 'observation.twin_updated',
  stale: 'observation.stale',
  candidateCreated: 'observation.candidate_created',
  candidateMerged: 'observation.candidate_merged',
} as const;

/** Memory governance events (§38.5): every scope/version change is auditable. */
export const MEMORY_EVENTS = {
  proposed: 'memory.proposed',
  approved: 'memory.approved',
  activated: 'memory.activated',
  superseded: 'memory.superseded',
  expired: 'memory.expired',
  corrected: 'memory.corrected',
  deleted: 'memory.deleted',
} as const;

/** Knowledge lifecycle events (§38.5): draft, publish, expiry, withdrawal, re-review. */
export const KNOWLEDGE_EVENTS = {
  drafted: 'knowledge.drafted',
  published: 'knowledge.published',
  expired: 'knowledge.expired',
  withdrawn: 'knowledge.withdrawn',
  needsReview: 'knowledge.needs_review',
} as const;

/** Optimisation and feedback facts (§13.4, §38.6): proposals are never self-approved. */
export const OPTIMIZATION_EVENTS = {
  proposed: 'optimization.proposed',
  approved: 'optimization.approved',
  tested: 'optimization.tested',
  canaryStarted: 'optimization.canary_started',
  applied: 'optimization.applied',
  rolledBack: 'optimization.rolled_back',
  rejected: 'optimization.rejected',
} as const;

export const FEEDBACK_EVENTS = {
  recorded: 'feedback.recorded',
  linked: 'feedback.linked',
} as const;

/** Verification facts (§13.2, §37.6): a conclusion is never folded into `task.completed`. */
export const VERIFICATION_EVENTS = {
  started: 'verification.started',
  completed: 'verification.completed',
  failed: 'verification.failed',
} as const;

/**
 * Schedule facts (§12.7).
 *
 * A firing is an event, and so is a refusal to fire: "this schedule was due and nothing was
 * created" is the one answer an operator cannot reconstruct from the task table, because the
 * task does not exist. Keeping `skipped` and `refused` as facts is what makes a silent
 * schedule distinguishable from a broken one.
 */
export const SCHEDULE_EVENTS = {
  created: 'schedule.created',
  updated: 'schedule.updated',
  paused: 'schedule.paused',
  resumed: 'schedule.resumed',
  ended: 'schedule.ended',
  fired: 'schedule.fired',
  skipped: 'schedule.skipped',
} as const;

export const ALL_KNOWN_EVENT_TYPES: readonly string[] = [
  ...Object.values(AGENT_EVENTS),
  ...Object.values(REGION_EVENTS),
  ...Object.values(TASK_EVENTS),
  ...Object.values(TOOL_EVENTS),
  ...Object.values(APPROVAL_EVENTS),
  ...Object.values(CONTROL_EVENTS),
  ...Object.values(VAULT_EVENTS),
  ...Object.values(NODE_EVENTS),
  ...Object.values(MODEL_EVENTS),
  ...Object.values(OBSERVATION_EVENTS),
  ...Object.values(MEMORY_EVENTS),
  ...Object.values(KNOWLEDGE_EVENTS),
  ...Object.values(OPTIMIZATION_EVENTS),
  ...Object.values(FEEDBACK_EVENTS),
  ...Object.values(VERIFICATION_EVENTS),
  ...Object.values(SCHEDULE_EVENTS),
];

/**
 * Commands (imperative) vs events (past tense). §7.1 requires the naming discipline so
 * an importer can never confuse intent with fact.
 */
export const COMMANDS = [
  'EnterRegion',
  'LeaveRegion',
  'StartTask',
  'CancelTask',
  'PauseAgent',
  'ResumeAgent',
  'PauseRegion',
  'ResumeRegion',
  'GlobalStop',
  'ApproveProposal',
  'RejectProposal',
  'RevokeSession',
  'AcquireLease',
  'ReleaseLease',
] as const;

export type CommandName = (typeof COMMANDS)[number];

/** Prefixes that indicate a past-tense fact; anything else is not an event type. */
const EVENT_SUFFIX_HINT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** Cheap structural check used by the outbox writer before persisting. */
export function looksLikeEventType(value: string): boolean {
  return EVENT_SUFFIX_HINT.test(value) && !value.endsWith('.request');
}
