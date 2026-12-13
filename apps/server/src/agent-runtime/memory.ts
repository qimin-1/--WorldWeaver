/**
 * Task memory: what a finished task leaves behind, and what a new one is told (WH-SPEC-001 §16).
 *
 * The gap this closes is specific. Before it, `loadHistory` filtered messages by `taskId`, so a
 * task saw nothing from any earlier task — the world had no memory across tasks at all, and
 * `memories` was empty in production while `assembleContext` was never given a candidate. A
 * manager asking "check the server" every day got the same blank context every day.
 *
 * Three decisions keep it honest:
 *
 *  - **Only a task that actually finished writes memory, and only from its own evidence.** The
 *    content is derived from the task's title, goal, outcome and verification — never from a
 *    model's summary of what it thinks it did. A memory that records an agent's own opinion of
 *    itself is how a system learns to be confidently wrong.
 *  - **The scope is `task`, owned by the task, written by an `agent`-scoped writer.** A worker
 *    cannot promote a task's experience into region or user memory; `canWriteScope` refuses, and
 *    `assertNotAuthorisation` refuses anything that reads like a standing permission (§16.4).
 *  - **Reading is scoped before ranking.** A turn reads `task` memories of the tasks it is
 *    continuing plus `agent` memories of itself, at or below the route's sensitivity — never a
 *    manager's `region` or `user` memory, not even as a snippet (§16.6).
 */

import type { Db, Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';
import type { MemoryCandidate } from '@world-harness/agents';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Sensitivity } from '@world-harness/protocol';
import {
  proposeMemory,
  recallMemories,
  type MemoryKind,
  type MemoryScope,
} from '@world-harness/memories';

/** How much a finished task's memory may say. A long memory is a prompt cost on every later turn. */
const MAX_MEMORY_CHARS = 1_200;

/** How many memories a turn is offered. The assembler's own cap still applies on top. */
const RECALL_LIMIT = 8;

/**
 * Turn a finished task into one memory.
 *
 * `evidence` is the task's own record: what it asked for, what it produced, and what the
 * independent verifier concluded. The text is assembled from those fields, so a reader can tell
 * exactly where each statement came from.
 *
 * Returns `null` when there is nothing worth remembering — a task that produced no answer, or one
 * whose memory already exists for this task id. Writing an empty memory would be worse than
 * writing none: it would occupy a slot in every later context.
 */
export async function rememberFinishedTask(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly agentInstanceId: string;
    readonly title: string;
    readonly goal: string;
    readonly status: string;
    /** The answer the agent gave, already trimmed. */
    readonly answer: string;
    /** The independent verifier's conclusion and reason, when there was one. */
    readonly verification: { readonly conclusion: string; readonly reason: string | null } | null;
    readonly capabilityNames: readonly string[];
    readonly nowMs: number;
  },
): Promise<{ readonly memoryId: string } | null> {
  const answer = input.answer.trim();
  if (answer.length === 0) return null;

  // One memory per task: a retried completion must not write a second copy of the same fact.
  const [existing] = await tx
    .select({ id: tables.memories.id })
    .from(tables.memories)
    .where(
      and(
        eq(tables.memories.tenantId, input.tenantId),
        eq(tables.memories.scope, 'task'),
        eq(tables.memories.ownerId, input.taskId),
      ),
    )
    .limit(1);
  if (existing !== undefined) return null;

  const lines = [
    `任务「${input.title}」（${input.status}）。`,
    `目标：${input.goal}`,
    answer.length > 600 ? `${answer.slice(0, 600)}…` : answer,
    input.verification === null
      ? '未做独立校验。'
      : `独立校验：${input.verification.conclusion}${
          input.verification.reason === null ? '' : `（${input.verification.reason}）`
        }`,
    input.capabilityNames.length === 0
      ? '未使用任何能力。'
      : `使用的能力：${input.capabilityNames.join('、')}。`,
  ];
  const content = lines.join('\n').slice(0, MAX_MEMORY_CHARS);

  try {
    const record = await proposeMemory(tx, {
      tenantId: input.tenantId,
      scope: 'task',
      ownerId: input.taskId,
      kind: 'episodic' satisfies MemoryKind,
      content,
      // Provenance is mandatory: this memory cites the task it came from, so a later reader can
      // go back to the events and check it (§16.4).
      sourceRefs: [`task:${input.taskId}`, `agent:${input.agentInstanceId}`],
      createdBy: `agent:${input.agentInstanceId}`,
      sensitivity: 'internal',
      // A task's own record is a fact about what happened, not a claim that needs a human to
      // approve before it can be read back — and it can never be a permission (§16.4).
      requiresApproval: false,
      // A worker writes what it is allowed to write: task memory, and nothing wider.
      writerScope: 'agent' satisfies MemoryScope,
      nowMs: input.nowMs,
    });
    return { memoryId: record.id };
  } catch {
    // A memory that cannot be written — because the content tripped the authorisation check, or
    // the scope was refused — must not fail the task that produced it. The task is already
    // finished and its result is already durable; losing the memory is the smaller loss.
    return null;
  }
}

/**
 * What a turn may read.
 *
 * Deliberately narrow: the task's own memories, plus the agent's own. A worker does not read a
 * manager's region memory and never reads user memory — not because the ranking would hide it,
 * but because the query cannot return it (§16.6).
 */
export function readGrantFor(
  taskId: string | null,
  agentInstanceId: string,
  maxSensitivity: Sensitivity,
): {
  readonly allowedScopes: readonly MemoryScope[];
  readonly owners: Partial<Record<MemoryScope, readonly string[]>>;
  readonly maxSensitivity: Sensitivity;
} {
  const scopes: MemoryScope[] = ['agent'];
  const owners: Partial<Record<MemoryScope, readonly string[]>> = {
    agent: [agentInstanceId],
  };
  if (taskId !== null) {
    scopes.push('task');
    owners.task = [taskId];
  }
  return { allowedScopes: scopes, owners, maxSensitivity };
}

/**
 * Memories a turn should be offered, newest and most confident first.
 *
 * A read failure returns an empty list rather than throwing: losing memory must never cost a
 * turn, and an empty context is honest about having none.
 */
export async function memoriesForTurn(
  db: Db | Tx,
  input: {
    readonly tenantId: string;
    readonly taskId: string | null;
    readonly agentInstanceId: string;
    readonly maxSensitivity: Sensitivity;
    readonly nowMs: number;
  },
): Promise<readonly MemoryCandidate[]> {
  try {
    const recalled = await recallMemories(
      db,
      readGrantFor(input.taskId, input.agentInstanceId, input.maxSensitivity),
      { tenantId: input.tenantId, limit: RECALL_LIMIT, nowMs: input.nowMs },
    );
    return recalled.map((memory, index) => ({
      memory_id: memory.id,
      version: memory.version,
      scope: memory.scope,
      content: memory.content,
      // Recalled memories are already filtered by the grant's ceiling; the assembler filters
      // again on the effective sensitivity, and two filters are cheaper than one mistake.
      sensitivity: 'internal' as Sensitivity,
      // Recall returns confidence-ordered rows; the assembler re-sorts on this, so the index
      // preserves that order rather than flattening it to a constant.
      relevance: RECALL_LIMIT - index,
      expires_at: null,
    }));
  } catch {
    return [];
  }
}

/** The memories of the tasks a region recently ran — the raw material for "what did we learn". */
export async function recentTaskMemories(
  db: Db | Tx,
  tenantId: string,
  limit = 20,
): Promise<readonly { id: string; ownerId: string; content: string; createdAt: string }[]> {
  const rows = await db
    .select({
      id: tables.memories.id,
      ownerId: tables.memories.ownerId,
      content: tables.memories.content,
      createdAt: tables.memories.createdAt,
    })
    .from(tables.memories)
    .where(
      and(
        eq(tables.memories.tenantId, tenantId),
        eq(tables.memories.scope, 'task'),
        inArray(tables.memories.status, ['active', 'proposed']),
      ),
    )
    .orderBy(desc(tables.memories.createdAt))
    .limit(Math.min(limit, 100));
  return rows.map((row) => ({
    id: row.id,
    ownerId: row.ownerId,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
  }));
}
