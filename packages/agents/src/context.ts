/**
 * Context assembly (WH-SPEC-001 §8.6, §16.6, §51.2).
 *
 * Every model call is fed a context assembled here, and here is where three spec rules are
 * actually enforced:
 *
 *  1. **Least data (§51.2)**: the assembler is given candidates with explicit scopes; it
 *     filters by permission BEFORE anything reaches the model. It never "sends everything
 *     and asks the model to ignore what it should not see" — that would already be a leak.
 *  2. **Bounded budget (§16.6, §46.4)**: memories, observations and history are capped by
 *     item count and an estimated token budget, so a large region cannot flood the window.
 *  3. **Reproducibility (§8.6)**: the result carries the exact version references of every
 *     memory, event, knowledge item and artifact it included. That is what makes "what did
 *     the model actually see" answerable after the fact, which is required for audit.
 *
 * A deliberate omission: the assembler does not fetch anything itself. It receives already
 * authorised candidates from the caller (which holds a PresenceSession). Fetching inside the
 * assembler would put a data-access path outside the permission gate.
 */

import {
  ProtocolError,
  type Sensitivity,
  maxSensitivity,
  SENSITIVITY_RANK,
} from '@world-harness/protocol';

import type { ChatMessage, ToolSchema } from '@world-harness/models';

/** A memory the caller is allowed to offer. Scope is already authorised by the caller. */
export interface MemoryCandidate {
  readonly memory_id: string;
  readonly version: number;
  readonly scope: string;
  readonly content: string;
  readonly sensitivity: Sensitivity;
  /** Higher is more relevant; the assembler sorts descending. */
  readonly relevance: number;
  readonly expires_at?: string | null;
}

export interface ObservationCandidate {
  readonly observation_id: string;
  readonly subject: string;
  readonly summary: string;
  readonly sensitivity: Sensitivity;
  readonly occurred_at: string;
  readonly stale: boolean;
  readonly relevance: number;
}

export interface KnowledgeCandidate {
  readonly knowledge_id: string;
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly relevance: number;
}

export interface ArtifactCandidate {
  readonly artifact_id: string;
  readonly media_type: string;
  readonly description: string;
  readonly size_bytes: number;
}

export interface PendingApproval {
  readonly approval_id: string;
  readonly capability: string;
  readonly risk: string;
  readonly summary: string;
  readonly expires_at: string;
}

export interface AssembleInput {
  /** Role definition for THIS task, pinned to a version (§8.1). */
  readonly role: {
    readonly role: string;
    readonly definition_version: number;
    readonly persona: string;
    readonly output_requirements: string;
  };
  /** Absent for a conversation turn: an agent answering chat holds no task (§8.5). */
  readonly task?: {
    readonly task_id: string;
    readonly title: string;
    readonly goal: string;
    readonly completion_criteria: readonly string[];
    readonly current_step: string | null;
    readonly attempt_id: string;
  };
  /** Absent while the agent is outside every region; a presence session is what puts it in one (§10.3). */
  readonly region?: {
    readonly region_id: string;
    readonly display_name: string;
    readonly notes: string;
  };
  /** Tools the model may see. The gateway re-checks on execution (§11.2). */
  readonly tools: readonly ToolSchema[];
  readonly observations?: readonly ObservationCandidate[];
  readonly memories?: readonly MemoryCandidate[];
  readonly knowledge?: readonly KnowledgeCandidate[];
  readonly artifacts?: readonly ArtifactCandidate[];
  readonly approvals?: readonly PendingApproval[];
  /**
   * One extra system section, placed just before the output requirements. The runtime uses it for
   * facts that change from turn to turn — the regions a task may enter, the base tools' rules —
   * so the fixed part of the prompt stays byte-identical between runs.
   */
  readonly notes?: string;
  /** The user's latest instruction, already classified (§8.5). */
  readonly user_message?: { readonly kind: string; readonly body: string };
  /** Recent conversation, oldest first. Bounded by `limits.maxHistoryMessages`. */
  readonly history?: readonly ChatMessage[];
  /** The highest sensitivity the model profile is cleared for. */
  readonly max_sensitivity: Sensitivity;
  /** Sensitivity of the task itself; participates in the effective level (§51.1). */
  readonly task_sensitivity?: Sensitivity;
  readonly limits?: Partial<ContextLimits>;
}

export interface ContextLimits {
  readonly maxMemories: number;
  readonly maxObservations: number;
  readonly maxKnowledge: number;
  readonly maxArtifacts: number;
  readonly maxHistoryMessages: number;
  /** Rough character budget for the whole assembled context. */
  readonly maxCharacters: number;
}

/**
 * Conservative characters-per-token, used to turn a model's token window into a character budget.
 *
 * One character is charged as one token. For English that over-charges by about 4x, which only
 * means the guard leaves room unused — harmless. For Chinese it is right, and for the rare
 * character that costs two tokens it is the closest a character count can get. Erring the other
 * way would let a request through that the provider then rejects, which is the failure this guard
 * exists to prevent.
 */
export const CHARS_PER_TOKEN_FLOOR = 1;

/**
 * Defaults for a caller that does not know the model's window.
 *
 * Chosen to fit a 32k-token model alongside tool schemas and generation room (§17.10). When the
 * window *is* known, `contextLimitsForWindow` derives a budget from it instead of using these.
 */
export const DEFAULT_CONTEXT_LIMITS: ContextLimits = {
  maxMemories: 12,
  maxObservations: 10,
  maxKnowledge: 5,
  maxArtifacts: 10,
  maxHistoryMessages: 12,
  maxCharacters: 24_000,
};

/**
 * The character budget implied by a model's real context window.
 *
 * The window is shared between input and output, so the output reservation comes off the top: a
 * model that can read a million tokens but must be allowed to write a hundred thousand of them
 * has nine hundred thousand left for the prompt. Returning `null` means the caller does not know
 * the window and should keep the default.
 *
 * This is the number that made the console unusable: the runtime was refusing every turn in a
 * 50-message conversation against a flat 24,000-character cap while the model could take a
 * million tokens. A budget that ignores the model is not a safety limit, it is a broken one.
 */
export function contextLimitsForWindow(window: {
  readonly maxContextTokens: number | null;
  readonly maxOutputTokens: number | null;
}): Partial<ContextLimits> | null {
  const context = window.maxContextTokens;
  if (context === null || !Number.isFinite(context) || context <= 0) return null;

  // A window with no stated output cap gets a tenth of it, so a large prompt cannot leave the
  // model no room to answer at all.
  const reservedOutput =
    window.maxOutputTokens !== null && Number.isFinite(window.maxOutputTokens)
      ? Math.max(0, window.maxOutputTokens)
      : Math.floor(context / 10);

  const inputTokens = Math.max(0, context - reservedOutput);
  return { maxCharacters: Math.floor(inputTokens * CHARS_PER_TOKEN_FLOOR) };
}

/** Version references for everything that went into the context (§8.6). */
export interface ContextProvenance {
  readonly definition_version: number;
  /** `null` for a conversation turn, which is bound to no task. */
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly memory_refs: readonly { memory_id: string; version: number }[];
  readonly observation_refs: readonly string[];
  readonly knowledge_refs: readonly { knowledge_id: string; version: number }[];
  readonly artifact_refs: readonly string[];
  readonly approval_refs: readonly string[];
  readonly included_user_message: boolean;
  readonly history_message_count: number;
  readonly dropped: {
    readonly memories: number;
    readonly observations: number;
    readonly knowledge: number;
    readonly artifacts: number;
  };
}

export interface AssembledContext {
  readonly messages: readonly ChatMessage[];
  /** Tools the model is allowed to see. Execution is re-authorised separately. */
  readonly tools: readonly ToolSchema[];
  /** Effective sensitivity of the assembled content. */
  readonly sensitivity: Sensitivity;
  readonly provenance: ContextProvenance;
  readonly estimatedCharacters: number;
}

/**
 * Build the message list for one model call.
 *
 * The system message is assembled in a fixed order so two runs with the same inputs produce
 * byte-identical prompts — which is what makes prompt-level regression tests possible and
 * makes the provenance record meaningful.
 */
export function assembleContext(input: AssembleInput): AssembledContext {
  const limits: ContextLimits = { ...DEFAULT_CONTEXT_LIMITS, ...input.limits };

  // --- permission filter happens FIRST, before any budget accounting ---------
  // A candidate above the model's cleared sensitivity is dropped here, not "sent and
  // ignored". Sending it would already have leaked it to the provider (§51.2).
  const clearedMemories = input.memories?.filter(isCleared(input.max_sensitivity)) ?? [];
  const clearedObservations = input.observations?.filter(isCleared(input.max_sensitivity)) ?? [];

  // --- rank then cap -------------------------------------------------------
  const memories = [...clearedMemories]
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limits.maxMemories);
  // Expired memories must not enter the default context (§16.5).
  const nowIso = new Date().toISOString();
  const usableMemories = memories.filter(
    (memory) =>
      memory.expires_at === null || memory.expires_at === undefined || memory.expires_at > nowIso,
  );

  const observations = [...clearedObservations]
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limits.maxObservations);

  const knowledge = [...(input.knowledge ?? [])]
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limits.maxKnowledge);

  const artifacts = [...(input.artifacts ?? [])].slice(0, limits.maxArtifacts);
  const approvals = input.approvals ?? [];
  const history = [...(input.history ?? [])].slice(-limits.maxHistoryMessages);

  const sections: string[] = [];

  sections.push(
    [
      `You are a ${input.role.role} in the World Harness.`,
      `Definition version: ${input.role.definition_version}.`,
      '',
      input.role.persona,
    ].join('\n'),
  );

  if (input.task !== undefined) {
    sections.push(
      [
        '## Current task',
        `Task: ${input.task.title} (${input.task.task_id}, attempt ${input.task.attempt_id})`,
        `Goal: ${input.task.goal}`,
        input.task.current_step === null ? '' : `Current step: ${input.task.current_step}`,
        '',
        'Completion criteria:',
        ...input.task.completion_criteria.map((criterion) => `- ${criterion}`),
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    );
  }

  if (input.region !== undefined) {
    sections.push(
      [
        `## Region`,
        `${input.region.display_name} (${input.region.region_id})`,
        input.region.notes,
      ].join('\n'),
    );
  }

  if (observations.length > 0) {
    sections.push(
      [
        '## Observations (facts as of the times shown)',
        ...observations.map(
          (o) =>
            `- [${o.occurred_at}] ${o.subject}: ${o.summary}${o.stale ? ' (POSSIBLY STALE — verify before acting)' : ''}`,
        ),
      ].join('\n'),
    );
  }

  if (usableMemories.length > 0) {
    sections.push(
      [
        '## Remembered context',
        ...usableMemories.map((m) => `- (${m.scope}, v${m.version}) ${m.content}`),
      ].join('\n'),
    );
  }

  if (knowledge.length > 0) {
    sections.push(
      [
        '## Reference knowledge',
        ...knowledge.map((k) => `- ${k.title} (v${k.version}): ${k.body}`),
      ].join('\n'),
    );
  }

  if (artifacts.length > 0) {
    sections.push(
      [
        '## Available artifacts',
        ...artifacts.map(
          (a) => `- ${a.artifact_id} (${a.media_type}, ${a.size_bytes} bytes): ${a.description}`,
        ),
      ].join('\n'),
    );
  }

  if (approvals.length > 0) {
    sections.push(
      [
        '## Pending approvals (do not assume they are granted)',
        ...approvals.map(
          (a) =>
            `- ${a.approval_id}: ${a.capability} at risk ${a.risk} — ${a.summary} (expires ${a.expires_at})`,
        ),
      ].join('\n'),
    );
  }

  if (input.tools.length > 0) {
    sections.push(
      [
        '## Tools',
        'Only these tools exist for you right now. Anything else is not available and asking for it will be refused.',
        ...input.tools.map((tool) => `- ${tool.name}: ${tool.description}`),
      ].join('\n'),
    );
  }

  if (input.notes !== undefined && input.notes.trim().length > 0) {
    sections.push(input.notes);
  }

  sections.push(`## Output requirements\n${input.role.output_requirements}`);

  const systemContent = sections.join('\n\n');

  // --- budget the whole thing ---------------------------------------------
  const messages: ChatMessage[] = [{ role: 'system', content: systemContent }];
  for (const message of history) messages.push(message);
  if (input.user_message !== undefined) {
    messages.push({ role: 'user', content: input.user_message.body });
  }

  const estimatedCharacters = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (estimatedCharacters > limits.maxCharacters) {
    // Refuse rather than silently truncate: a truncated context can drop a completion
    // criterion or a safety instruction, and the model would never know it was missing.
    throw new ProtocolError('VALIDATION_FAILED', 'assembled context exceeds the character budget', {
      details: {
        estimated_characters: estimatedCharacters,
        max_characters: limits.maxCharacters,
        hint: 'reduce history or memory limits, or split the task',
      },
    });
  }

  const sensitivity = collectSensitivity(input);

  return {
    messages,
    tools: input.tools,
    sensitivity,
    estimatedCharacters,
    provenance: {
      definition_version: input.role.definition_version,
      task_id: input.task?.task_id ?? null,
      attempt_id: input.task?.attempt_id ?? null,
      memory_refs: usableMemories.map((m) => ({ memory_id: m.memory_id, version: m.version })),
      observation_refs: observations.map((o) => o.observation_id),
      knowledge_refs: knowledge.map((k) => ({ knowledge_id: k.knowledge_id, version: k.version })),
      artifact_refs: artifacts.map((a) => a.artifact_id),
      approval_refs: approvals.map((a) => a.approval_id),
      included_user_message: input.user_message !== undefined,
      history_message_count: history.length,
      dropped: {
        memories: (input.memories?.length ?? 0) - usableMemories.length,
        observations: (input.observations?.length ?? 0) - observations.length,
        knowledge: (input.knowledge?.length ?? 0) - knowledge.length,
        artifacts: (input.artifacts?.length ?? 0) - artifacts.length,
      },
    },
  };
}

function isCleared(maxSensitivity: Sensitivity) {
  return <T extends { sensitivity: Sensitivity }>(candidate: T): boolean =>
    SENSITIVITY_RANK[candidate.sensitivity] <= SENSITIVITY_RANK[maxSensitivity];
}

/**
 * The effective sensitivity of an assembled context is the strictest thing actually in it.
 *
 * Two rules from §51.1:
 *  - sensitivity is INHERITED: a summary of a sensitive SMS is still sensitive, because the
 *    level describes the data, not the length of the text;
 *  - the level must reflect what was included, not what the profile *could* handle. Starting
 *    from `max_sensitivity` would overstate every request and needlessly block routing to
 *    cheaper providers for ordinary work.
 *
 * Everything above the profile's clearance was already filtered out by `isCleared`, so the
 * result here is by construction <= `max_sensitivity`.
 */
function collectSensitivity(input: AssembleInput): Sensitivity {
  let result: Sensitivity = input.task_sensitivity ?? 'internal';
  const consider = (level: Sensitivity): void => {
    result = maxSensitivity(result, level);
  };
  for (const memory of input.memories ?? []) {
    if (SENSITIVITY_RANK[memory.sensitivity] <= SENSITIVITY_RANK[input.max_sensitivity]) {
      consider(memory.sensitivity);
    }
  }
  for (const observation of input.observations ?? []) {
    if (SENSITIVITY_RANK[observation.sensitivity] <= SENSITIVITY_RANK[input.max_sensitivity]) {
      consider(observation.sensitivity);
    }
  }
  return result;
}
