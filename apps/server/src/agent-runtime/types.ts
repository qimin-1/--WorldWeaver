/**
 * Ports of the agent runtime (WH-SPEC-001 §8.3, §8.5, §12.3, §13).
 *
 * The runtime is two halves. `turn.ts` decides what happens — which status an agent is in, in
 * what order a task is verified and finished, what becomes of a turn that was stopped. This file
 * is the other half's contract: everything that touches the database or the model provider is a
 * method on `TurnStore`, so the decisions can be tested against a fake and the database
 * implementation can be tested against PostgreSQL on its own.
 */

import type { ChatMessage, ModelGateway } from '@world-harness/models';
import type {
  AgentStatus,
  CapabilityEntry,
  MemoryCandidate,
  RegionEntry,
  StopReason,
} from '@world-harness/agents';
import type { PresenceSession } from '@world-harness/regions';
import type { OperationEvidenceRow, OperationVerdict } from '@world-harness/kernel';
import type {
  Evidence,
  EvidenceGrade,
  VerificationCheck,
  VerificationConclusion,
} from '@world-harness/verification';
import type { Sensitivity } from '@world-harness/protocol';

/** The engine an agent's active profile routes to right now. */
export interface ModelRoute {
  readonly gateway: Pick<ModelGateway, 'call'>;
  readonly model: string;
  readonly providerSlug: string;
  /** Highest sensitivity this route may carry (§9.2). */
  readonly maxSensitivity: Sensitivity;
  /**
   * The model's real window, as the provider declared it.
   *
   * Carried on the route because the prompt budget has to be derived from the engine serving the
   * turn, not from a constant: a flat character cap is either too tight for a large-window model
   * (the turn is refused for no reason) or too loose for a small one (the provider rejects it).
   */
  readonly maxContextTokens: number | null;
  readonly maxOutputTokens: number | null;
}

export interface RoleInput {
  readonly role: string;
  readonly definition_version: number;
}

/** An inbox message taken by the runtime and not yet answered. */
export interface ClaimedMessage {
  readonly tenantId: string;
  readonly agentInstanceId: string;
  readonly id: string;
  readonly kind: string;
  readonly body: string;
}

/** A dispatched task taken by the runtime: its attempt is now running. */
export interface ClaimedTask {
  readonly tenantId: string;
  readonly agentInstanceId: string;
  readonly taskId: string;
  readonly attemptId: string;
}

export interface ConversationContext {
  readonly role: RoleInput;
  readonly history: readonly ChatMessage[];
  readonly route: ModelRoute;
  /** Every region, for `create_task` to name one. */
  readonly regions: readonly RegionEntry[];
  /** The capabilities a task can be given here: implemented by the centre and registered. */
  readonly capabilities: readonly CapabilityEntry[];
  /**
   * What the agent is allowed to remember, already filtered by scope and sensitivity (§16.6).
   *
   * A conversation turn reads only its own `agent` memories — never a task's, and never another
   * agent's. An empty list is a real answer, not a gap.
   */
  readonly memories: readonly MemoryCandidate[];
}

export interface TaskContext {
  readonly role: RoleInput;
  readonly task: {
    readonly title: string;
    readonly goal: string;
    readonly completion_criteria: readonly string[];
    readonly allowed_capabilities: readonly string[];
  };
  readonly history: readonly ChatMessage[];
  readonly route: ModelRoute;
  /** The regions the task may be run in, as they are now. */
  readonly regions: readonly RegionEntry[];
  /** The task's own memories plus the agent's, scoped before ranking (§16.6). */
  readonly memories: readonly MemoryCandidate[];
}

/** What the runtime needs to know about an agent and, for a task turn, its task. */
export interface TurnScope {
  readonly tenantId: string;
  readonly agentInstanceId: string;
  readonly taskId: string | null;
}

export interface TaskSummary {
  readonly task_id: string;
  readonly title: string;
  readonly status: string;
  readonly created_at: string;
}

/** The persistence the centre's own tools need. Bound to one turn by the store. */
export interface ToolkitActions {
  enterRegion(input: {
    readonly regionId: string;
  }): Promise<{ readonly session: PresenceSession; readonly region: RegionEntry }>;
  leaveRegion(sessionId: string): Promise<void>;
  createTask(input: {
    readonly title: string;
    readonly goal: string;
    readonly regionId: string;
    readonly capabilities: readonly string[];
    readonly completionCriteria: readonly string[];
  }): Promise<{ readonly taskId: string; readonly status: string }>;
  listTasks(limit: number): Promise<readonly TaskSummary[]>;
}

export interface ModelCallRecord {
  readonly scope: TurnScope;
  readonly attemptId: string | null;
  readonly traceId: string;
  readonly providerSlug: string;
  readonly model: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly costMinor: number | null;
  /** `null` for a call that returned. */
  readonly errorCode: string | null;
}

export interface RecordedVerification {
  readonly verificationId: string;
  readonly conclusion: VerificationConclusion;
  readonly failureReason: string | null;
}

export interface ReconciliationReport {
  /** Tasks found running with nobody running them, put back to `blocked`. */
  readonly parked_tasks: number;
  /** Agents found mid-turn with nothing to continue, put back to `idle`. */
  readonly released_agents: number;
}

export interface TurnStore {
  // --- taking work ---------------------------------------------------------
  /** Claim the oldest unanswered message of an agent that is free, or `null`. */
  claimConversation(tenantId: string): Promise<ClaimedMessage | null>;
  /** Claim the oldest dispatched task that the centre runs itself, or `null`. */
  claimTask(tenantId: string): Promise<ClaimedTask | null>;

  // --- reading -------------------------------------------------------------
  loadConversation(message: ClaimedMessage): Promise<ConversationContext>;
  loadTask(task: ClaimedTask): Promise<TaskContext>;
  /** Asked before every model call and every tool call (§4.10, §47.10). */
  shouldStop(scope: TurnScope): Promise<StopReason | null>;
  /**
   * Remaining model budget for the running task, from the persisted counters.
   *
   * `null` means unlimited (a conversation turn, or a task created without a ceiling). A ceiling
   * must survive a restart and be seen identically by two workers, so it is read from the
   * database rather than held in memory (§9.3).
   */
  remainingBudget(scope: TurnScope): Promise<number | null>;

  // --- writing during a turn -----------------------------------------------
  /** Move an agent to a status along a legal route. Resolves `false` when there is none. */
  setAgentStatus(scope: TurnScope, to: AgentStatus, reason: string): Promise<boolean>;
  /** Record what the agent is doing right now, as a step and an event. */
  recordStep(scope: TurnScope, step: string): Promise<void>;
  recordModelCall(record: ModelCallRecord): Promise<void>;

  // --- ending a conversation turn -----------------------------------------
  postAssistant(input: {
    readonly scope: TurnScope;
    readonly text: string;
    readonly providerSlug: string;
    readonly model: string;
    readonly tracePrefix: string;
  }): Promise<void>;
  /** Put a conversation agent back to idle, unless it was paused meanwhile. */
  settleAgent(scope: TurnScope): Promise<void>;
  /**
   * Give a claimed message back, so it is answered after a restart instead of being consumed
   * unanswered. Used when the process stops in the middle of a conversation turn.
   */
  unclaimMessage(messageId: string): Promise<void>;
  /** One admission pass, so a task created in chat does not wait for the next worker tick. */
  admitQueued(tenantId: string): Promise<void>;

  // --- ending a task turn --------------------------------------------------
  toolkitActions(scope: TurnScope & { readonly attemptId: string | null }): ToolkitActions;
  beginVerification(task: ClaimedTask): Promise<void>;
  operationsOf(task: ClaimedTask): Promise<readonly OperationEvidenceRow[]>;
  recordVerification(input: {
    readonly task: ClaimedTask;
    readonly executorPrincipal: string;
    readonly requiredGrade: EvidenceGrade;
    readonly evidence: readonly Evidence[];
    readonly checks: readonly VerificationCheck[];
  }): Promise<RecordedVerification>;
  finishTask(input: {
    readonly task: ClaimedTask;
    readonly status: 'succeeded' | 'failed';
    readonly result: Record<string, unknown>;
    readonly verdict: OperationVerdict;
  }): Promise<void>;
  /** Stop running a task without finishing it: blocked, or cancelled when asked. */
  parkTask(input: {
    readonly task: ClaimedTask;
    readonly detail: string;
    readonly cancel: boolean;
  }): Promise<void>;

  // --- housekeeping --------------------------------------------------------
  /**
   * Repair what a dead process left behind: tasks still marked running that nothing is running,
   * and agents left mid-turn. `staleBeforeMs` keeps a task another process may genuinely be
   * working on out of the sweep.
   */
  reconcile(
    tenantId: string,
    options: { readonly staleBeforeMs: number },
  ): Promise<ReconciliationReport>;
}
