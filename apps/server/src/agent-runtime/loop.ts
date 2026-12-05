/**
 * The agent runtime loop (WH-SPEC-001 §8.3, §12.3).
 *
 * A timer and nothing else clever. Each pass looks for work twice per tenant — a dispatched task
 * first, then an unanswered message — and starts it if there is room. The turn itself runs on
 * its own promise; the pass does not wait for it, because a turn is seconds or minutes of model
 * calls and the inbox must keep being read meanwhile.
 *
 * Three properties are deliberate:
 *
 *  - **Bounded.** At most `maxConcurrentTurns` run at once. Turns make model calls; without a
 *    ceiling a burst of messages would become a burst of provider requests.
 *  - **Never two owners.** Claiming is the store's compare-and-set (§40.2), so a slow pass that
 *    overlaps the next one, or a second process, cannot start the same message twice.
 *  - **Heals after a restart.** On start, and once a minute after, the store reconciles what a
 *    dead process left behind: a task marked running with nobody running it goes back to
 *    `blocked`, an agent left mid-turn goes back to `idle`.
 */

import { createArgumentValidator, type GatewayPorts } from '@world-harness/capabilities';

import { centreCapabilitySchema } from './executors.js';
import { runConversationTurn, runTaskTurn, type TurnDeps, type TurnOutcome } from './turn.js';

export interface AgentRuntimeOptions extends TurnDeps {
  readonly tenantIds: () => Promise<readonly string[]>;
  readonly pollMs: number;
  readonly maxConcurrentTurns: number;
  /** How long a task may show no progress before reconciliation treats it as abandoned. */
  readonly staleTaskMs: number;
  readonly reconcileEveryMs?: number;
}

export interface AgentRuntime {
  /** Resolves when every turn in flight has ended; in-flight model calls are cancelled first. */
  stop(): Promise<void>;
}

const MINUTE_MS = 60_000;

/**
 * The gateway's argument check for the capabilities the centre runs: a capability it does not
 * run has no schema, and a call with no schema is refused.
 */
export function centreArgumentValidator(): GatewayPorts['validateArgs'] {
  return createArgumentValidator({ schemaFor: centreCapabilitySchema }).validateArgs;
}

export function startAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  const inFlight = new Set<Promise<void>>();
  const controller = new AbortController();
  const deps: TurnDeps = { ...options, signal: controller.signal };
  let stopped = false;
  let passing = false;
  let lastReconcile = 0;
  let firstPass = true;

  const say = (line: string): void => options.log?.(line);
  const describe = (err: unknown): string => {
    const message = err instanceof Error ? err.message : String(err);
    // A failed query carries the database's own reason on `cause`; that reason — a constraint
    // name, a violation — is the part an operator needs, and it is absent from the message.
    const reason: unknown = err instanceof Error ? err.cause : undefined;
    const code = (reason as { code?: unknown } | null | undefined)?.code;
    if (typeof code !== 'string') return message;
    const detail = (reason as { detail?: unknown }).detail;
    return `${message} (${code}${typeof detail === 'string' ? `: ${detail}` : ''})`;
  };

  const launch = (run: () => Promise<TurnOutcome>): void => {
    const turn: Promise<void> = run()
      .then((outcome) => {
        say(
          `agent runtime: ${outcome.kind} ${outcome.status} steps=${outcome.steps} tools=${outcome.toolCalls}` +
            (outcome.error === null ? '' : ` error=${outcome.error}`),
        );
      })
      .catch((err: unknown) => {
        say(`agent runtime: a turn crashed: ${describe(err)}`);
      })
      .finally(() => {
        inFlight.delete(turn);
      });
    inFlight.add(turn);
  };

  const reconcile = async (tenantId: string, staleBeforeMs: number): Promise<void> => {
    try {
      const report = await options.store.reconcile(tenantId, { staleBeforeMs });
      if (report.parked_tasks > 0 || report.released_agents > 0) {
        say(
          `agent runtime: reconciled ${report.parked_tasks} abandoned task(s) and released ${report.released_agents} agent(s)`,
        );
      }
    } catch (err) {
      say(`agent runtime: reconciliation failed: ${describe(err)}`);
    }
  };

  const pass = async (): Promise<void> => {
    if (passing || stopped) return;
    passing = true;
    try {
      const dueForReconcile = Date.now() - lastReconcile >= (options.reconcileEveryMs ?? MINUTE_MS);
      if (dueForReconcile) lastReconcile = Date.now();
      // Right after a start nothing of this process is in flight. Afterwards only work that has
      // shown no progress for a long while is treated as abandoned, which keeps a turn that is
      // merely slow — or belongs to another process — out of the sweep.
      const staleBeforeMs = firstPass ? MINUTE_MS : options.staleTaskMs;
      firstPass = false;

      for (const tenantId of await options.tenantIds()) {
        if (dueForReconcile) await reconcile(tenantId, staleBeforeMs);
        while (!stopped && inFlight.size < options.maxConcurrentTurns) {
          const task = await options.store.claimTask(tenantId);
          if (task !== null) {
            launch(() => runTaskTurn(deps, task));
            continue;
          }
          const message = await options.store.claimConversation(tenantId);
          if (message !== null) {
            launch(() => runConversationTurn(deps, message));
            continue;
          }
          break;
        }
      }
    } catch (err) {
      say(`agent runtime: a pass failed: ${describe(err)}`);
    } finally {
      passing = false;
    }
  };

  const timer = setInterval(() => void pass(), options.pollMs);
  timer.unref();
  void pass();

  return {
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled([...inFlight]);
    },
  };
}
