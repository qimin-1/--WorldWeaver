/**
 * The agent runtime: the loop that gives the world's agents a model and lets them act.
 *
 * Composed here from the pieces behind it — the store, the tool gateway's ports, the capability
 * registry and the turn orchestration — so `main.ts` wires one function.
 */

import { count, eq } from 'drizzle-orm';

import type { TurnLimits } from '@world-harness/agents';
import { tables, type Db } from '@world-harness/events';
import { createGatewayPorts, type AppConfig } from '@world-harness/kernel';
import { ProtocolError } from '@world-harness/protocol';
import type { Pool } from 'pg';

import type { ChatModelRuntime } from '../model-runtime.js';
import { createDbTurnStore, type AgentModelRuntime } from './db-store.js';
import { centreExecutors } from './executors.js';
import { centreArgumentValidator, startAgentRuntime, type AgentRuntime } from './loop.js';

const MINUTE_MS = 60_000;
const HISTORY_MESSAGES = 12;

export interface AgentRuntimeWiring {
  readonly config: AppConfig;
  readonly db: Db;
  readonly pool: Pool;
  readonly modelRuntime: ChatModelRuntime;
  readonly log?: (line: string) => void;
}

/**
 * Model providers that are enabled, for the startup log.
 *
 * An enabled row is what both ways of connecting a provider produce — the `WH_MODEL_*` settings
 * and the console's connection panel — so this counts either. Whether a key still resolves is
 * found out on the turn that uses it.
 */
export async function countConnectedModelProviders(db: Db): Promise<number> {
  const [row] = await db
    .select({ connected: count() })
    .from(tables.modelProviders)
    .where(eq(tables.modelProviders.enabled, true));
  return Number(row?.connected ?? 0);
}

/** True of a model runtime that can resolve an agent's engine and record what it spent. */
export function canRunAgents(modelRuntime: ChatModelRuntime): modelRuntime is AgentModelRuntime {
  return modelRuntime.resolveModel !== undefined && modelRuntime.recordModelUsage !== undefined;
}

/** Refuse to start an agent runtime against a model runtime that cannot take a step. */
export function assertCanRunAgents(
  modelRuntime: ChatModelRuntime,
): asserts modelRuntime is AgentModelRuntime {
  if (!canRunAgents(modelRuntime)) {
    throw new ProtocolError(
      'VERSION_INCOMPATIBLE',
      'the agent runtime needs a model runtime that can resolve models and record usage',
    );
  }
}

export function startAgentRuntimeForServer(wiring: AgentRuntimeWiring): AgentRuntime {
  const { config, db, pool, modelRuntime } = wiring;
  assertCanRunAgents(modelRuntime);
  const agents = config.agents;
  const limits: TurnLimits = {
    maxSteps: agents.maxSteps,
    maxOutputTokens: agents.maxOutputTokens,
    stepTimeoutMs: agents.stepTimeoutMs,
  };

  return startAgentRuntime({
    store: createDbTurnStore({
      db,
      pool,
      modelRuntime,
      regionDefaults: {
        max_workers: config.regions.defaultMaxWorkers,
        max_observers: config.regions.defaultMaxObservers,
        session_ttl_seconds: config.regions.defaultSessionTtlSeconds,
      },
      maxSessionTtlSeconds: config.sessions.maxTtlSeconds,
      historyMessages: HISTORY_MESSAGES,
      defaultTaskBudgetMinor: config.models.defaultTaskBudgetMinor,
    }),
    ports: createGatewayPorts({ db, pool, validateArgs: centreArgumentValidator() }),
    executors: (tenantId, agentInstanceId) =>
      centreExecutors(db, tenantId, pool, `agent:${agentInstanceId}`),
    limits,
    judge: agents.judgeEnabled,
    ...(wiring.log === undefined ? {} : { log: wiring.log }),
    tenantIds: async () =>
      (await db.select({ id: tables.tenants.id }).from(tables.tenants)).map((row) => row.id),
    pollMs: agents.pollMs,
    maxConcurrentTurns: agents.maxConcurrentTurns,
    // A turn that only calls the model writes no progress between steps, so the threshold is
    // the longest a legal turn can take, plus a margin.
    staleTaskMs: Math.max(agents.maxSteps * agents.stepTimeoutMs + MINUTE_MS, 15 * MINUTE_MS),
  });
}

export { runConversationTurn, runTaskTurn, type TurnOutcome } from './turn.js';
export { buildTurnChecks, parseJudgeVerdict, type OperationFact } from './verify.js';
export { createToolkit, type CapabilityExecutorEntry } from './toolkit.js';
export { createDbTurnStore, VERIFIER_PRINCIPAL, type AgentModelRuntime } from './db-store.js';
export type {
  ClaimedMessage,
  ClaimedTask,
  ModelRoute,
  TaskContext,
  TurnScope,
  TurnStore,
} from './types.js';
