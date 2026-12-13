/**
 * The agent runtime's store, backed by PostgreSQL (WH-SPEC-001 §8.3, §8.5, §12.3, §13).
 *
 * Every method is one transaction, and the two that take work are written so two callers can
 * never take the same piece: inbox rows and dispatched tasks are selected `FOR UPDATE SKIP
 * LOCKED`, and an agent is moved to `queued` by a compare-and-set on its own status rather than
 * by reading the status and writing it back.
 *
 * Taking work also respects the user's stop: nothing is claimed while the world is stopped
 * (§4.10). That is checked inside the claiming transaction, so a stop that lands a moment
 * before the claim still wins.
 */

import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Pool } from 'pg';

import { readBudget, type ChatMessage } from '@world-harness/models';
import {
  activateInstance,
  assertTransition,
  recordProgress,
  transitionPath,
  type AgentStatus,
  type EventAppender,
  type RegionEntry,
  type StopReason,
} from '@world-harness/agents';
import {
  concludeOperation,
  operationsForAttempt,
  readGlobalStop,
  type OperationVerdict,
} from '@world-harness/kernel';
import { EventStore, tables, withTransaction, type Db, type Tx } from '@world-harness/events';
import { AGENT_EVENTS, newId, ProtocolError, TASK_EVENTS } from '@world-harness/protocol';
import {
  capacityForRegion,
  closeSession,
  enterRegionForTask,
  type PresenceSession,
} from '@world-harness/regions';
import {
  acknowledgeCancel,
  admitTask,
  assertDispatchable,
  assertTaskTransition,
  completeTask,
  createTask,
  nextQueuedTaskId,
  recordTaskProgress,
  startTask,
} from '@world-harness/tasks';
import { assertIndependent, recordVerification } from '@world-harness/verification';

import { centreExecutors } from './executors.js';
import { memoriesForTurn, rememberFinishedTask } from './memory.js';
import type { ChatModelRuntime } from '../model-runtime.js';
import type {
  ClaimedMessage,
  ClaimedTask,
  ConversationContext,
  ModelCallRecord,
  ModelRoute,
  ReconciliationReport,
  RecordedVerification,
  RoleInput,
  TaskContext,
  TaskSummary,
  ToolkitActions,
  TurnScope,
  TurnStore,
} from './types.js';

/** A model runtime that can resolve an agent's engine and write to the usage ledger. */
export type AgentModelRuntime = ChatModelRuntime &
  Required<Pick<ChatModelRuntime, 'resolveModel' | 'recordModelUsage'>>;

export interface DbTurnStoreOptions {
  readonly db: Db;
  readonly pool: Pool;
  readonly modelRuntime: AgentModelRuntime;
  readonly regionDefaults: {
    readonly max_workers: number;
    readonly max_observers: number;
    readonly session_ttl_seconds: number;
  };
  readonly maxSessionTtlSeconds: number;
  /** How many earlier messages of the same agent a turn sees. */
  readonly historyMessages: number;
  /** Model-spend ceiling given to a task an agent creates for itself, in minor units. */
  readonly defaultTaskBudgetMinor: number;
  readonly nowMs?: () => number;
}

/** The verifier is never the agent that did the work (§13.3). */
export const VERIFIER_PRINCIPAL = 'verifier:centre';

const TASK_TERMINAL = ['succeeded', 'failed', 'cancelled', 'partially_succeeded', 'result_unknown'];
const AGENT_MID_TURN: readonly AgentStatus[] = [
  'queued',
  'reasoning',
  'waiting_tool',
  'executing',
  'verifying',
];

type InboxText = { text?: unknown };

type TaskStatus = Parameters<typeof assertTaskTransition>[0];

function textOf(body: unknown): string {
  if (body === null || typeof body !== 'object') return '';
  const text = (body as InboxText).text;
  return typeof text === 'string' ? text : '';
}

/** What the creator is told about a finished task: the worker's answer, and for a failure why. */
function taskOutcomeDetail(
  result: Record<string, unknown>,
  status: 'succeeded' | 'failed',
): string {
  const summary = typeof result['summary'] === 'string' ? result['summary'] : '';
  if (status === 'succeeded') return summary;
  const reasons = typeof result['reasons'] === 'string' ? result['reasons'] : '';
  return [reasons, summary.length === 0 ? '' : `执行者的回答：\n${summary}`]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/** True for a task the coding worker runs; the centre leaves those alone. */
function isCodingTask(spec: unknown): boolean {
  return (
    spec !== null &&
    typeof spec === 'object' &&
    (spec as { data_scope?: { code_task?: unknown } }).data_scope?.code_task !== undefined
  );
}

function listOf(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]) : [];
}

export function createDbTurnStore(options: DbTurnStoreOptions): TurnStore {
  const { db, pool } = options;
  const nowMs = options.nowMs ?? Date.now;
  /** Provider row ids by slug, so each model call does not cost a lookup. */
  const providerIds = new Map<string, Promise<string>>();

  const appender =
    (tx: Tx, tenantId: string, agentInstanceId: string): EventAppender =>
    async (eventType, data) => {
      const at = new Date(nowMs()).toISOString();
      return new EventStore(tx).append(
        {
          tenant_id: tenantId,
          occurred_at: at,
          received_at: at,
          source: { kind: 'agent', id: agentInstanceId },
          subject: { kind: 'agent_instance', id: agentInstanceId },
          agent_instance_id: agentInstanceId,
          sensitivity: 'internal',
          event_type: eventType,
          data,
        },
        newId(),
      );
    };

  /** Move an agent along a legal route, one transition and one event per step. */
  async function moveAgent(
    tx: Tx,
    tenantId: string,
    agentInstanceId: string,
    to: AgentStatus,
    reason: string,
  ): Promise<boolean> {
    const where = and(
      eq(tables.agentInstances.tenantId, tenantId),
      eq(tables.agentInstances.id, agentInstanceId),
    );
    const [agent] = await tx
      .select({ status: tables.agentInstances.status })
      .from(tables.agentInstances)
      .where(where)
      .for('update');
    if (agent === undefined) return false;

    const from = agent.status as AgentStatus;
    const path = transitionPath(from, to);
    if (path.length === 0) return from === to;

    const append = appender(tx, tenantId, agentInstanceId);
    let at = from;
    for (const step of path) {
      assertTransition(at, step);
      await tx
        .update(tables.agentInstances)
        .set({
          status: step,
          updatedAt: new Date(nowMs()),
          version: sql`${tables.agentInstances.version} + 1`,
        })
        .where(where);
      await append(AGENT_EVENTS.statusChanged, { from_status: at, to_status: step, reason });
      at = step;
    }
    return true;
  }

  /**
   * Take an agent off whatever it was doing. A paused agent stays paused — pausing is the
   * user's act — but loses its task pointer, so resuming it makes it available again.
   */
  async function releaseAgent(
    tx: Tx,
    tenantId: string,
    agentInstanceId: string,
    reason: string,
  ): Promise<void> {
    const where = and(
      eq(tables.agentInstances.tenantId, tenantId),
      eq(tables.agentInstances.id, agentInstanceId),
    );
    const [agent] = await tx
      .select({ status: tables.agentInstances.status })
      .from(tables.agentInstances)
      .where(where)
      .for('update');
    if (agent === undefined) return;
    if (agent.status !== 'paused') await moveAgent(tx, tenantId, agentInstanceId, 'idle', reason);
    await tx
      .update(tables.agentInstances)
      .set({
        currentTaskId: null,
        currentStep: null,
        currentRegionId: null,
        lastProgressAt: new Date(nowMs()),
        updatedAt: new Date(nowMs()),
        version: sql`${tables.agentInstances.version} + 1`,
      })
      .where(where);
  }

  /** End every presence session of a task and release every operation of its attempt. */
  async function closeTaskResources(
    tx: Tx,
    tenantId: string,
    taskId: string,
    attemptId: string,
    verdict: OperationVerdict,
  ): Promise<void> {
    const operations = await operationsForAttempt(db, tenantId, attemptId);
    for (const operation of operations) {
      await concludeOperation(tx, { tenantId, operationId: operation.operation_id, verdict });
    }
    // Leaving is what makes the session's authority lapse (§10.3); the agent is no longer there.
    const sessions = await tx
      .select({ id: tables.presenceSessions.id })
      .from(tables.presenceSessions)
      .where(
        and(
          eq(tables.presenceSessions.tenantId, tenantId),
          eq(tables.presenceSessions.taskId, taskId),
          eq(tables.presenceSessions.status, 'active'),
        ),
      );
    for (const session of sessions) await closeSession(tx, tenantId, session.id, nowMs());
  }

  /**
   * Tell the agent that asked for a task how the task ended, in the same transaction.
   *
   * A task an agent creates in conversation is that agent's promise to the user. Without this the
   * conversation ended at "a task has been created" and the result never came back: the first
   * real run left the user holding a task id and no answer. The record is written by the runtime
   * — not said by a model — and says so, so a reader can tell it from the agent's own words.
   * A task a person created needs no such record: the task panel is where they look.
   */
  async function reportToCreator(
    tx: Tx,
    tenantId: string,
    input: {
      readonly taskId: string;
      readonly title: string;
      readonly createdBy: string;
      readonly status: 'succeeded' | 'failed' | 'blocked' | 'cancelled';
      readonly detail: string;
    },
  ): Promise<void> {
    const prefix = 'agent:';
    if (!input.createdBy.startsWith(prefix)) return;
    const creator = input.createdBy.slice(prefix.length);
    const headline = {
      succeeded: `任务「${input.title}」已完成，并通过了独立校验。`,
      failed: `任务「${input.title}」没有通过校验。`,
      blocked: `任务「${input.title}」没有做完，已置为受阻。`,
      cancelled: `任务「${input.title}」已按要求取消。`,
    }[input.status];
    await tx.insert(tables.taskInbox).values({
      id: newId(),
      tenantId,
      agentInstanceId: creator,
      taskId: null,
      sessionId: null,
      kind: 'assistant',
      body: {
        text: input.detail.length === 0 ? headline : `${headline}\n\n${input.detail}`,
        from: creator,
        role: 'assistant',
        origin: 'task-result',
        task_id: input.taskId,
        task_status: input.status,
      },
      claimedAt: new Date(nowMs()),
    });
  }

  async function regionEntries(
    reader: Db | Tx,
    tenantId: string,
    ids?: readonly string[],
  ): Promise<RegionEntry[]> {
    const rows = await reader
      .select({
        id: tables.regions.id,
        displayName: tables.regions.displayName,
        state: tables.regions.actualState,
      })
      .from(tables.regions)
      .where(
        and(
          eq(tables.regions.tenantId, tenantId),
          ids === undefined ? undefined : inArray(tables.regions.id, [...ids]),
        ),
      )
      .orderBy(asc(tables.regions.displayName));
    return rows.map((row) => ({
      id: row.id,
      display_name: row.displayName,
      state: row.state,
    }));
  }

  /**
   * Name, for each region, which of the given capabilities it provides.
   *
   * A region's latest version declares its capabilities (§11.1). One with no declared set grants
   * whatever a task asks for, which is the same rule `enterRegionForTask` applies, so the two
   * cannot disagree about what a task would get.
   */
  async function withProvided(
    regions: readonly RegionEntry[],
    tenantId: string,
    names: readonly string[],
  ): Promise<RegionEntry[]> {
    const versions = await db
      .selectDistinctOn([tables.regionVersions.regionId], {
        regionId: tables.regionVersions.regionId,
        bundle: tables.regionVersions.bundle,
      })
      .from(tables.regionVersions)
      .where(eq(tables.regionVersions.tenantId, tenantId))
      .orderBy(tables.regionVersions.regionId, desc(tables.regionVersions.versionNo));
    const declared = new Map(
      versions.map((version) => [
        version.regionId,
        listOf((version.bundle as { capabilities?: unknown } | null)?.capabilities),
      ]),
    );
    return regions.map((region) => {
      const set = declared.get(region.id);
      const provides =
        set === undefined || set.length === 0
          ? [...names]
          : names.filter((name) => set.includes(name));
      return provides.length === 0 ? region : { ...region, provides };
    });
  }

  async function roleOf(tenantId: string, agentInstanceId: string): Promise<RoleInput> {
    const [row] = await db
      .select({
        definitionVersion: tables.agentInstances.definitionVersion,
        role: tables.agentDefinitionVersions.role,
      })
      .from(tables.agentInstances)
      .innerJoin(
        tables.agentDefinitionVersions,
        and(
          eq(
            tables.agentDefinitionVersions.agentDefinitionId,
            tables.agentInstances.agentDefinitionId,
          ),
          eq(tables.agentDefinitionVersions.versionNo, tables.agentInstances.definitionVersion),
          eq(tables.agentDefinitionVersions.tenantId, tables.agentInstances.tenantId),
        ),
      )
      .where(
        and(
          eq(tables.agentInstances.tenantId, tenantId),
          eq(tables.agentInstances.id, agentInstanceId),
        ),
      )
      .limit(1);
    if (row === undefined) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `agent instance ${agentInstanceId} has no published definition version to act as`,
        { details: { agent_instance_id: agentInstanceId } },
      );
    }
    return { role: row.role, definition_version: row.definitionVersion };
  }

  /**
   * What the agent was already told, for the model's context.
   *
   * Scoped to the conversation or the task the turn is about: a message addressed to another
   * task belongs to that task's context. Left in, it reached a worker as an instruction it could
   * neither follow nor ignore — the first real task on a seeded deployment answered a question
   * about "the tests" that had been put to a different task days earlier.
   */
  async function loadHistory(
    tenantId: string,
    agentInstanceId: string,
    excludeId: string,
    scope: { readonly taskId: string | null },
  ): Promise<ChatMessage[]> {
    const rows = await db
      .select({
        kind: tables.taskInbox.kind,
        body: tables.taskInbox.body,
        createdAt: tables.taskInbox.createdAt,
      })
      .from(tables.taskInbox)
      .where(
        and(
          eq(tables.taskInbox.tenantId, tenantId),
          eq(tables.taskInbox.agentInstanceId, agentInstanceId),
          ne(tables.taskInbox.id, excludeId),
          or(eq(tables.taskInbox.kind, 'assistant'), isNotNull(tables.taskInbox.claimedAt)),
          scope.taskId === null
            ? isNull(tables.taskInbox.taskId)
            : eq(tables.taskInbox.taskId, scope.taskId),
        ),
      )
      .orderBy(desc(tables.taskInbox.createdAt))
      .limit(options.historyMessages * 2);

    const messages: ChatMessage[] = [];
    // Newest first above; the model reads oldest first.
    for (const row of [...rows].reverse()) {
      const content = textOf(row.body).trim();
      if (content.length === 0) continue;
      messages.push({ role: row.kind === 'assistant' ? 'assistant' : 'user', content });
    }
    return messages.slice(-options.historyMessages);
  }

  async function routeOf(tenantId: string, agentInstanceId: string): Promise<ModelRoute> {
    const resolved = await options.modelRuntime.resolveModel({ tenantId, agentInstanceId });
    return {
      gateway: resolved.gateway,
      model: resolved.model,
      providerSlug: resolved.providerSlug,
      maxSensitivity: resolved.maxSensitivity,
      maxContextTokens: resolved.maxContextTokens,
      maxOutputTokens: resolved.maxOutputTokens,
    };
  }

  // -------------------------------------------------------------------------
  // Taking work
  // -------------------------------------------------------------------------

  async function claimConversation(tenantId: string): Promise<ClaimedMessage | null> {
    return withTransaction(pool, async (tx) => {
      if ((await readGlobalStop(tx, tenantId)).stopped) return null;

      const rows = await tx
        .select({ message: tables.taskInbox, status: tables.agentInstances.status })
        .from(tables.taskInbox)
        .innerJoin(
          tables.agentInstances,
          eq(tables.agentInstances.id, tables.taskInbox.agentInstanceId),
        )
        .where(
          and(
            eq(tables.taskInbox.tenantId, tenantId),
            isNull(tables.taskInbox.claimedAt),
            // Messages addressed to the agent. A message addressed to a task is meant for that
            // task's turn, and answering it from a conversation would answer out of context.
            isNull(tables.taskInbox.taskId),
            ne(tables.taskInbox.kind, 'assistant'),
            eq(tables.agentInstances.tenantId, tenantId),
            inArray(tables.agentInstances.status, ['idle', 'sleeping']),
            isNull(tables.agentInstances.currentTaskId),
          ),
        )
        .orderBy(asc(tables.taskInbox.createdAt))
        .limit(5)
        .for('update', { skipLocked: true, of: tables.taskInbox });

      for (const { message, status } of rows) {
        if (status === 'sleeping') {
          try {
            await activateInstance(
              tx,
              appender(tx, tenantId, message.agentInstanceId),
              tenantId,
              message.agentInstanceId,
              'a message arrived',
            );
          } catch {
            // Woken by someone else in the meantime; leave this message for the next pass.
            continue;
          }
        }
        // Compare-and-set: only one caller can be the one that found the agent idle.
        const taken = await tx
          .update(tables.agentInstances)
          .set({
            status: 'queued',
            updatedAt: new Date(nowMs()),
            version: sql`${tables.agentInstances.version} + 1`,
          })
          .where(
            and(
              eq(tables.agentInstances.tenantId, tenantId),
              eq(tables.agentInstances.id, message.agentInstanceId),
              eq(tables.agentInstances.status, 'idle'),
              isNull(tables.agentInstances.currentTaskId),
            ),
          )
          .returning({ id: tables.agentInstances.id });
        if (taken.length === 0) continue;

        await tx
          .update(tables.taskInbox)
          .set({ claimedAt: new Date(nowMs()) })
          .where(eq(tables.taskInbox.id, message.id));
        await appender(
          tx,
          tenantId,
          message.agentInstanceId,
        )(AGENT_EVENTS.inboxClaimed, {
          message_id: message.id,
          kind: message.kind,
        });
        return {
          tenantId,
          agentInstanceId: message.agentInstanceId,
          id: message.id,
          kind: message.kind,
          body: textOf(message.body),
        };
      }
      return null;
    });
  }

  async function claimTask(tenantId: string): Promise<ClaimedTask | null> {
    return withTransaction(pool, async (tx) => {
      if ((await readGlobalStop(tx, tenantId)).stopped) return null;

      const rows = await tx
        .select({
          task: tables.tasks,
          agentStatus: tables.agentInstances.status,
          agentId: tables.taskAttempts.agentInstanceId,
        })
        .from(tables.tasks)
        .innerJoin(tables.taskAttempts, eq(tables.taskAttempts.id, tables.tasks.currentAttemptId))
        .innerJoin(
          tables.agentInstances,
          eq(tables.agentInstances.id, tables.taskAttempts.agentInstanceId),
        )
        .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.status, 'dispatching')))
        .orderBy(asc(tables.tasks.updatedAt))
        .limit(5)
        .for('update', { skipLocked: true, of: tables.tasks });

      for (const row of rows) {
        if (isCodingTask(row.task.spec)) continue;
        // A paused agent accepts no new work (§8.3); the task waits for it to be resumed.
        if (row.agentStatus === 'paused') continue;
        if (row.task.currentAttemptId === null || row.agentId === null) continue;

        await assertDispatchable(tx, tenantId, row.task.id);
        await startTask(tx, { tenantId, taskId: row.task.id, nowMs: nowMs() });
        return {
          tenantId,
          agentInstanceId: row.agentId,
          taskId: row.task.id,
          attemptId: row.task.currentAttemptId,
        };
      }
      return null;
    });
  }

  // -------------------------------------------------------------------------

  return {
    claimConversation,
    claimTask,

    async loadConversation(message: ClaimedMessage): Promise<ConversationContext> {
      const [role, history, route, regions, executors] = await Promise.all([
        roleOf(message.tenantId, message.agentInstanceId),
        loadHistory(message.tenantId, message.agentInstanceId, message.id, { taskId: null }),
        routeOf(message.tenantId, message.agentInstanceId),
        regionEntries(db, message.tenantId),
        centreExecutors(db, message.tenantId, pool, `agent:${message.agentInstanceId}`, nowMs),
      ]);
      // Only what can actually be run: implemented by the centre and registered for this tenant.
      const capabilities = [...executors.values()].map((entry) => ({
        name: entry.definition.name,
        description: entry.definition.description,
      }));
      return {
        role,
        history,
        route,
        // Which region provides which capability, so the task lands where its tools are.
        regions: await withProvided(
          regions,
          message.tenantId,
          capabilities.map((c) => c.name),
        ),
        capabilities,
        memories: await memoriesForTurn(db, {
          tenantId: message.tenantId,
          // A conversation turn holds no task, so it reads only what this agent itself remembers.
          taskId: null,
          agentInstanceId: message.agentInstanceId,
          maxSensitivity: route.maxSensitivity,
          nowMs: nowMs(),
        }),
      };
    },

    async loadTask(task: ClaimedTask): Promise<TaskContext> {
      const [row] = await db
        .select({
          title: tables.tasks.title,
          goal: tables.tasks.goal,
          spec: tables.tasks.spec,
          allowedRegions: tables.tasks.allowedRegions,
          allowedCapabilities: tables.tasks.allowedCapabilities,
        })
        .from(tables.tasks)
        .where(and(eq(tables.tasks.tenantId, task.tenantId), eq(tables.tasks.id, task.taskId)))
        .limit(1);
      if (row === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', `task ${task.taskId} does not exist`);
      }
      const criteria = listOf((row.spec as { completion_criteria?: unknown })?.completion_criteria);
      const [role, history, route, regions] = await Promise.all([
        roleOf(task.tenantId, task.agentInstanceId),
        loadHistory(task.tenantId, task.agentInstanceId, '', { taskId: task.taskId }),
        routeOf(task.tenantId, task.agentInstanceId),
        regionEntries(db, task.tenantId, listOf(row.allowedRegions)),
      ]);
      return {
        role,
        task: {
          title: row.title,
          goal: row.goal,
          completion_criteria: criteria.length > 0 ? criteria : ['the goal is achieved'],
          allowed_capabilities: listOf(row.allowedCapabilities),
        },
        history,
        route,
        regions,
        memories: await memoriesForTurn(db, {
          tenantId: task.tenantId,
          taskId: task.taskId,
          agentInstanceId: task.agentInstanceId,
          maxSensitivity: route.maxSensitivity,
          nowMs: nowMs(),
        }),
      };
    },

    async shouldStop(scope: TurnScope): Promise<StopReason | null> {
      if ((await readGlobalStop(db, scope.tenantId)).stopped) return 'global_stop';
      const [agent] = await db
        .select({ status: tables.agentInstances.status })
        .from(tables.agentInstances)
        .where(
          and(
            eq(tables.agentInstances.tenantId, scope.tenantId),
            eq(tables.agentInstances.id, scope.agentInstanceId),
          ),
        )
        .limit(1);
      if (agent?.status === 'paused') return 'agent_paused';
      if (scope.taskId !== null) {
        const [task] = await db
          .select({ status: tables.tasks.status })
          .from(tables.tasks)
          .where(and(eq(tables.tasks.tenantId, scope.tenantId), eq(tables.tasks.id, scope.taskId)))
          .limit(1);
        if (task?.status === 'cancel_requested') return 'cancel_requested';
      }
      return null;
    },

    async remainingBudget(scope: TurnScope): Promise<number | null> {
      // A conversation turn has no task to charge; the tenant-level policy is not this module's
      // concern, so an unbounded conversation is `null`, not a guess.
      if (scope.taskId === null) return null;
      const verdict = await readBudget(db, scope.tenantId, scope.taskId);
      return verdict.remainingMinor;
    },

    setAgentStatus: (scope, to, reason) =>
      withTransaction(pool, (tx) =>
        moveAgent(tx, scope.tenantId, scope.agentInstanceId, to, reason),
      ),

    async recordStep(scope: TurnScope, step: string): Promise<void> {
      await withTransaction(pool, async (tx) => {
        if (scope.taskId === null) {
          await recordProgress(
            tx,
            appender(tx, scope.tenantId, scope.agentInstanceId),
            scope.tenantId,
            scope.agentInstanceId,
            step,
          );
          return;
        }
        await recordTaskProgress(tx, {
          tenantId: scope.tenantId,
          taskId: scope.taskId,
          step,
          summary: step.slice(0, 200),
          nowMs: nowMs(),
        });
      });
    },

    async recordModelCall(record: ModelCallRecord): Promise<void> {
      const key = `${record.scope.tenantId}:${record.providerSlug}`;
      let lookup = providerIds.get(key);
      if (lookup === undefined) {
        lookup = options.db
          .select({ id: tables.modelProviders.id })
          .from(tables.modelProviders)
          .where(
            and(
              eq(tables.modelProviders.tenantId, record.scope.tenantId),
              eq(tables.modelProviders.slug, record.providerSlug),
            ),
          )
          .limit(1)
          .then((rows) => rows[0]?.id ?? '');
        providerIds.set(key, lookup);
      }
      const providerId = await lookup;
      if (providerId.length === 0) {
        throw new ProtocolError(
          'PROVIDER_UNHEALTHY',
          `model provider ${record.providerSlug} is not connected`,
        );
      }
      await options.modelRuntime.recordModelUsage({
        tenantId: record.scope.tenantId,
        providerId,
        model: record.model,
        agentInstanceId: record.scope.agentInstanceId,
        taskId: record.scope.taskId,
        attemptId: record.attemptId,
        inputTokens: record.usage.inputTokens,
        outputTokens: record.usage.outputTokens,
        costMinor: record.costMinor,
        sensitivity: 'internal',
        traceId: record.traceId,
        status: record.errorCode === null ? 'succeeded' : 'failed',
        errorCode: record.errorCode,
      });
    },

    async postAssistant(input): Promise<void> {
      await withTransaction(pool, async (tx) => {
        await tx.insert(tables.taskInbox).values({
          id: newId(),
          tenantId: input.scope.tenantId,
          agentInstanceId: input.scope.agentInstanceId,
          taskId: input.scope.taskId,
          sessionId: null,
          kind: 'assistant',
          body: {
            text: input.text,
            from: input.scope.agentInstanceId,
            role: 'assistant',
            provider_slug: input.providerSlug,
            model: input.model,
            model_request_trace: input.tracePrefix,
          },
          claimedAt: new Date(nowMs()),
        });
      });
    },

    settleAgent: (scope) =>
      withTransaction(pool, (tx) =>
        releaseAgent(tx, scope.tenantId, scope.agentInstanceId, 'turn ended'),
      ),

    async unclaimMessage(messageId: string): Promise<void> {
      await withTransaction(pool, async (tx) => {
        await tx
          .update(tables.taskInbox)
          .set({ claimedAt: null })
          .where(and(eq(tables.taskInbox.id, messageId), ne(tables.taskInbox.kind, 'assistant')));
      });
    },

    async admitQueued(tenantId: string): Promise<void> {
      await withTransaction(pool, async (tx) => {
        const candidateId = await nextQueuedTaskId(tx, { tenantId, nowMs: nowMs() });
        if (candidateId === null) return;
        await admitTask(tx, { tenantId, taskId: candidateId, nowMs: nowMs() });
      });
    },

    toolkitActions(scope): ToolkitActions {
      return {
        async enterRegion({ regionId }) {
          const taskId = scope.taskId;
          if (taskId === null) {
            throw new ProtocolError(
              'PERMISSION_DENIED',
              'only an agent running a task can enter a region',
            );
          }
          return withTransaction(pool, async (tx) => {
            const [task] = await tx
              .select({ allowed: tables.tasks.allowedCapabilities })
              .from(tables.tasks)
              .where(and(eq(tables.tasks.tenantId, scope.tenantId), eq(tables.tasks.id, taskId)))
              .limit(1);
            const allowed = listOf(task?.allowed);

            // Ask for what the region provides within the task's allowance: one capability the
            // region does not have must not keep the agent out of the rest.
            const [version] = await tx
              .select({ bundle: tables.regionVersions.bundle })
              .from(tables.regionVersions)
              .where(
                and(
                  eq(tables.regionVersions.tenantId, scope.tenantId),
                  eq(tables.regionVersions.regionId, regionId),
                ),
              )
              .orderBy(desc(tables.regionVersions.versionNo))
              .limit(1);
            const declared = listOf(
              (version?.bundle as { capabilities?: unknown } | undefined)?.capabilities,
            );
            const requested =
              declared.length === 0 ? allowed : allowed.filter((name) => declared.includes(name));
            if (requested.length === 0) {
              throw new ProtocolError(
                'PERMISSION_DENIED',
                'this region provides none of the capabilities the task allows',
                { details: { region_id: regionId, allowed_capabilities: allowed } },
              );
            }

            const capacity = await capacityForRegion(tx, scope.tenantId, regionId, {
              max_workers: options.regionDefaults.max_workers,
              max_observers: options.regionDefaults.max_observers,
              session_ttl_seconds: options.regionDefaults.session_ttl_seconds,
            });
            const session: PresenceSession = await enterRegionForTask(tx, {
              tenantId: scope.tenantId,
              regionId,
              taskId,
              agentInstanceId: scope.agentInstanceId,
              requestedCapabilities: requested,
              sessionTtlSeconds: Math.min(
                capacity.session_ttl_seconds,
                options.maxSessionTtlSeconds,
              ),
              nowMs: nowMs(),
            });

            const [region] = await tx
              .select({
                displayName: tables.regions.displayName,
                state: tables.regions.actualState,
              })
              .from(tables.regions)
              .where(eq(tables.regions.id, regionId))
              .limit(1);
            // The console places an agent by this column: entering is what moves it.
            await tx
              .update(tables.agentInstances)
              .set({
                currentRegionId: regionId,
                updatedAt: new Date(nowMs()),
                version: sql`${tables.agentInstances.version} + 1`,
              })
              .where(eq(tables.agentInstances.id, scope.agentInstanceId));
            return {
              session,
              region: {
                id: regionId,
                display_name: region?.displayName ?? regionId,
                state: region?.state ?? 'unknown',
              },
            };
          });
        },

        async leaveRegion(sessionId) {
          await withTransaction(pool, async (tx) => {
            await closeSession(tx, scope.tenantId, sessionId, nowMs());
            await tx
              .update(tables.agentInstances)
              .set({
                currentRegionId: null,
                updatedAt: new Date(nowMs()),
                version: sql`${tables.agentInstances.version} + 1`,
              })
              .where(eq(tables.agentInstances.id, scope.agentInstanceId));
          });
        },

        createTask(input) {
          return withTransaction(pool, async (tx) => {
            const created = await createTask(tx, {
              tenantId: scope.tenantId,
              title: input.title,
              goal: input.goal,
              createdBy: `agent:${scope.agentInstanceId}`,
              allowedRegions: [input.regionId],
              allowedCapabilities: input.capabilities,
              completionCriteria: input.completionCriteria,
              // An agent-authored task gets the same ceiling an operator-authored one would:
              // an unbounded task is how a loop spends without limit.
              budget: { max_model_cost: options.defaultTaskBudgetMinor },
              queue: true,
              nowMs: nowMs(),
            });
            return { taskId: created.taskId, status: created.status };
          });
        },

        async listTasks(limit) {
          const rows = await db
            .select({
              id: tables.tasks.id,
              title: tables.tasks.title,
              status: tables.tasks.status,
              createdAt: tables.tasks.createdAt,
            })
            .from(tables.tasks)
            .where(eq(tables.tasks.tenantId, scope.tenantId))
            .orderBy(desc(tables.tasks.createdAt))
            .limit(limit);
          const summaries: TaskSummary[] = rows.map((row) => ({
            task_id: row.id,
            title: row.title,
            status: row.status,
            created_at: row.createdAt.toISOString(),
          }));
          return summaries;
        },
      };
    },

    async beginVerification(task: ClaimedTask): Promise<void> {
      await withTransaction(pool, async (tx) => {
        const [row] = await tx
          .select({ status: tables.tasks.status })
          .from(tables.tasks)
          .where(and(eq(tables.tasks.tenantId, task.tenantId), eq(tables.tasks.id, task.taskId)))
          .for('update');
        if (row === undefined)
          throw new ProtocolError('VALIDATION_FAILED', `task ${task.taskId} does not exist`);
        if (row.status === 'cancel_requested') {
          // Verification of a task the user just cancelled would be moot; the caller parks it.
          throw new ProtocolError('VALIDATION_FAILED', `task ${task.taskId} was cancelled`);
        }
        assertTaskTransition(row.status as TaskStatus, 'verifying');
        await tx
          .update(tables.tasks)
          .set({
            status: 'verifying',
            updatedAt: new Date(nowMs()),
            version: sql`${tables.tasks.version} + 1`,
          })
          .where(eq(tables.tasks.id, task.taskId));
        const at = new Date(nowMs()).toISOString();
        await new EventStore(tx).append(
          {
            tenant_id: task.tenantId,
            occurred_at: at,
            received_at: at,
            source: { kind: 'system', id: 'agent-runtime' },
            subject: { kind: 'task', id: task.taskId },
            task_id: task.taskId,
            attempt_id: task.attemptId,
            sensitivity: 'internal',
            event_type: TASK_EVENTS.verificationStarted,
            data: { verifier: VERIFIER_PRINCIPAL },
          },
          newId(),
        );
        await moveAgent(
          tx,
          task.tenantId,
          task.agentInstanceId,
          'verifying',
          'verifying the result',
        );
      });
    },

    operationsOf: (task) => operationsForAttempt(db, task.tenantId, task.attemptId),

    async recordVerification(input): Promise<RecordedVerification> {
      assertIndependent(input.executorPrincipal, VERIFIER_PRINCIPAL);
      const view = await withTransaction(pool, (tx) =>
        recordVerification(tx, {
          tenantId: input.task.tenantId,
          taskId: input.task.taskId,
          attemptId: input.task.attemptId,
          verifierPrincipalId: VERIFIER_PRINCIPAL,
          criteriaVersion: 1,
          requiredGrade: input.requiredGrade,
          evidence: [...input.evidence],
          checks: [...input.checks],
          nowMs: nowMs(),
        }),
      );
      await withTransaction(pool, async (tx) => {
        const at = new Date(nowMs()).toISOString();
        await new EventStore(tx).append(
          {
            tenant_id: input.task.tenantId,
            occurred_at: at,
            received_at: at,
            source: { kind: 'agent', id: VERIFIER_PRINCIPAL },
            subject: { kind: 'task', id: input.task.taskId },
            task_id: input.task.taskId,
            attempt_id: input.task.attemptId,
            sensitivity: 'internal',
            event_type: TASK_EVENTS.verificationFinished,
            data: { verification_id: view.verification_id, conclusion: view.conclusion },
          },
          newId(),
        );
      });
      return {
        verificationId: view.verification_id,
        conclusion: view.conclusion,
        failureReason: view.failure_reason,
      };
    },

    async finishTask(input): Promise<void> {
      await withTransaction(pool, async (tx) => {
        const { tenantId, taskId, attemptId } = input.task;
        const [task] = await tx
          .select({
            title: tables.tasks.title,
            goal: tables.tasks.goal,
            createdBy: tables.tasks.createdBy,
            allowedCapabilities: tables.tasks.allowedCapabilities,
          })
          .from(tables.tasks)
          .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.id, taskId)))
          .limit(1);

        await closeTaskResources(tx, tenantId, taskId, attemptId, input.verdict);
        await completeTask(tx, {
          tenantId,
          taskId,
          status: input.status,
          result: input.result,
          nowMs: nowMs(),
        });
        await tx
          .update(tables.agentInstances)
          .set({ currentRegionId: null })
          .where(eq(tables.agentInstances.id, input.task.agentInstanceId));

        if (task !== undefined) {
          // What this task leaves behind. Written in the same transaction as the completion, so a
          // task cannot be finished while its memory is lost — and a memory cannot exist for a
          // task that never finished.
          await rememberFinishedTask(tx, {
            tenantId,
            taskId,
            agentInstanceId: input.task.agentInstanceId,
            title: task.title,
            goal: task.goal,
            status: input.status,
            answer: typeof input.result['summary'] === 'string' ? input.result['summary'] : '',
            verification:
              typeof input.result['verification_id'] === 'string'
                ? {
                    conclusion: input.verdict,
                    reason:
                      typeof input.result['reasons'] === 'string' ? input.result['reasons'] : null,
                  }
                : null,
            capabilityNames: listOf(task.allowedCapabilities),
            nowMs: nowMs(),
          });

          await reportToCreator(tx, tenantId, {
            taskId,
            title: task.title,
            createdBy: task.createdBy,
            status: input.status,
            detail: taskOutcomeDetail(input.result, input.status),
          });
        }
      });
    },

    async parkTask(input): Promise<void> {
      await withTransaction(pool, async (tx) => {
        const { tenantId, taskId, attemptId, agentInstanceId } = input.task;
        const at = nowMs();
        const [task] = await tx
          .select()
          .from(tables.tasks)
          .where(and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.id, taskId)))
          .for('update');
        if (task === undefined) return;

        await closeTaskResources(tx, tenantId, taskId, attemptId, 'abandoned');

        if (task.status === 'cancel_requested') {
          // The user asked to cancel and the turn is over, so nothing is left in flight.
          await acknowledgeCancel(tx, {
            tenantId,
            taskId,
            acknowledgedBy: 'agent-runtime',
            outcome: { status: 'cancelled' },
            nowMs: at,
            detail: input.detail,
          });
          await reportToCreator(tx, tenantId, {
            taskId,
            title: task.title,
            createdBy: task.createdBy,
            status: 'cancelled',
            detail: input.detail,
          });
        } else if (!TASK_TERMINAL.includes(task.status)) {
          // `verifying` cannot go to `blocked` directly; back to `running` first.
          let status = task.status as TaskStatus;
          if (status === 'verifying') {
            assertTaskTransition(status, 'running');
            await tx
              .update(tables.tasks)
              .set({ status: 'running', updatedAt: new Date(at) })
              .where(eq(tables.tasks.id, taskId));
            status = 'running';
          }
          assertTaskTransition(status, 'blocked');
          await tx
            .update(tables.tasks)
            .set({
              status: 'blocked',
              updatedAt: new Date(at),
              version: sql`${tables.tasks.version} + 1`,
            })
            .where(eq(tables.tasks.id, taskId));
          const occurredAt = new Date(at).toISOString();
          await new EventStore(tx).append(
            {
              tenant_id: tenantId,
              occurred_at: occurredAt,
              received_at: occurredAt,
              source: { kind: 'system', id: 'agent-runtime' },
              subject: { kind: 'task', id: taskId },
              task_id: taskId,
              attempt_id: attemptId,
              sensitivity: 'internal',
              event_type: 'task.blocked',
              data: { from: task.status, detail: input.detail },
            },
            newId(),
          );
          await reportToCreator(tx, tenantId, {
            taskId,
            title: task.title,
            createdBy: task.createdBy,
            status: 'blocked',
            detail: input.detail,
          });
        }

        await releaseAgent(tx, tenantId, agentInstanceId, input.detail);
      });
    },

    async reconcile(tenantId: string, reconcileOptions): Promise<ReconciliationReport> {
      let parkedTasks = 0;
      let releasedAgents = 0;
      await withTransaction(pool, async (tx) => {
        const at = nowMs();

        /** Put a centre task that nobody is running back to `blocked`, with the reason on record. */
        const park = async (
          task: { id: string; status: string; title: string; createdBy: string },
          detail: string,
        ): Promise<void> => {
          const from = task.status as TaskStatus;
          if (from === 'verifying') {
            // `verifying` cannot go to `blocked` directly; back to `running` first.
            assertTaskTransition('verifying', 'running');
            await tx
              .update(tables.tasks)
              .set({ status: 'running', updatedAt: new Date(at) })
              .where(eq(tables.tasks.id, task.id));
          }
          assertTaskTransition(from === 'verifying' ? 'running' : from, 'blocked');
          await tx
            .update(tables.tasks)
            .set({
              status: 'blocked',
              updatedAt: new Date(at),
              version: sql`${tables.tasks.version} + 1`,
            })
            .where(eq(tables.tasks.id, task.id));
          const occurredAt = new Date(at).toISOString();
          await new EventStore(tx).append(
            {
              tenant_id: tenantId,
              occurred_at: occurredAt,
              received_at: occurredAt,
              source: { kind: 'system', id: 'agent-runtime' },
              subject: { kind: 'task', id: task.id },
              task_id: task.id,
              sensitivity: 'internal',
              event_type: 'task.blocked',
              data: { from: task.status, detail },
            },
            newId(),
          );
          await reportToCreator(tx, tenantId, {
            taskId: task.id,
            title: task.title,
            createdBy: task.createdBy,
            status: 'blocked',
            detail,
          });
          parkedTasks += 1;
        };

        // --- tasks nobody is running -------------------------------------------
        // Tasks first: an agent is released below because its task is no longer running.
        const unattended = await tx
          .select({
            id: tables.tasks.id,
            status: tables.tasks.status,
            title: tables.tasks.title,
            createdBy: tables.tasks.createdBy,
            spec: tables.tasks.spec,
            attemptId: tables.tasks.currentAttemptId,
          })
          .from(tables.tasks)
          .where(
            and(
              eq(tables.tasks.tenantId, tenantId),
              inArray(tables.tasks.status, ['dispatching', 'running', 'verifying']),
              // A task that showed progress recently may be a turn in flight somewhere else.
              lt(tables.tasks.updatedAt, new Date(at - reconcileOptions.staleBeforeMs)),
            ),
          )
          .orderBy(asc(tables.tasks.id))
          .limit(200);
        for (const task of unattended) {
          // Coding tasks belong to the coding worker, which keeps its own operation records.
          if (isCodingTask(task.spec)) continue;
          if (task.attemptId === null) {
            await park(task, 'never started: no attempt was assigned');
          } else {
            await closeTaskResources(tx, tenantId, task.id, task.attemptId, 'abandoned');
            await park(task, 'no progress for longer than a turn can take');
          }
        }

        // --- agents left holding nothing to continue ---------------------------
        const agents = await tx
          .select({
            id: tables.agentInstances.id,
            status: tables.agentInstances.status,
            currentTaskId: tables.agentInstances.currentTaskId,
          })
          .from(tables.agentInstances)
          .where(
            and(
              eq(tables.agentInstances.tenantId, tenantId),
              or(
                inArray(tables.agentInstances.status, [...AGENT_MID_TURN]),
                isNotNull(tables.agentInstances.currentTaskId),
              ),
            ),
          )
          .for('update');

        for (const agent of agents) {
          let stuck = agent.currentTaskId === null;
          if (agent.currentTaskId !== null) {
            const [task] = await tx
              .select({ status: tables.tasks.status })
              .from(tables.tasks)
              .where(
                and(eq(tables.tasks.tenantId, tenantId), eq(tables.tasks.id, agent.currentTaskId)),
              )
              .limit(1);
            // A task that is finished, parked or gone is not something an agent can continue.
            if (
              task === undefined ||
              TASK_TERMINAL.includes(task.status) ||
              task.status === 'blocked'
            ) {
              stuck = true;
            }
          }
          if (!stuck) continue;
          await releaseAgent(tx, tenantId, agent.id, 'reconciled after an interruption');
          releasedAgents += 1;
        }
      });
      return { parked_tasks: parkedTasks, released_agents: releasedAgents };
    },
  };
}
