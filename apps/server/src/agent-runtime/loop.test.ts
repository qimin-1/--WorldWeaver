/**
 * The runtime loop's own behaviour (WH-SPEC-001 §8.3).
 *
 * The turns the loop starts are covered in `turn.test.ts`. What is left to show here is what the
 * loop does around them: housekeeping that fails is reported with its reason and tried again, a
 * repair is reported once where an operator reads the log, and stopping ends the polling.
 */

import { describe, expect, it } from 'vitest';
import type { GatewayPorts } from '@world-harness/capabilities';

import type { TurnStore } from './types.js';
import { startAgentRuntime, type AgentRuntimeOptions } from './loop.js';

const MINUTE_MS = 60_000;

/** Unused by a pass that finds no work; the loop reads these only when it starts a turn. */
const idlePorts = {} as GatewayPorts;

/** A store where every method is replaced, so a pass finds no work unless a test provides it. */
type StorePieces = Partial<TurnStore>;

function runtimeWith(
  store: StorePieces,
  log: (line: string) => void,
  overrides: Partial<AgentRuntimeOptions> = {},
): ReturnType<typeof startAgentRuntime> {
  const options: AgentRuntimeOptions = {
    store: store as TurnStore,
    ports: idlePorts,
    executors: async () => new Map(),
    limits: { maxSteps: 2, maxOutputTokens: 256, stepTimeoutMs: 1_000 },
    judge: false,
    tenantIds: async () => ['tenant-1'],
    pollMs: 5,
    maxConcurrentTurns: 1,
    staleTaskMs: 25 * MINUTE_MS,
    reconcileEveryMs: 20,
    log,
    ...overrides,
  };
  return startAgentRuntime(options);
}

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; waited < 2_000; waited += 5) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the condition was not reached in time');
}

describe('agent runtime loop', () => {
  it('reports a failed reconciliation with the database’s own reason, and keeps going', async () => {
    const lines: string[] = [];
    let attempts = 0;
    const store: StorePieces = {
      reconcile: async () => {
        attempts += 1;
        throw new Error('Failed query: insert into "events"', {
          // The shape a failed query carries: the database's answer sits on `cause`.
          cause: {
            code: '23505',
            detail: 'duplicate key value violates unique constraint "events_aggregate_seq_uq"',
          },
        });
      },
      claimTask: async () => null,
      claimConversation: async () => null,
    };

    const runtime = runtimeWith(store, (line) => lines.push(line));
    await until(() => attempts >= 2);
    await runtime.stop();

    expect(lines[0]).toContain(
      'reconciliation failed: Failed query: insert into "events" (23505: duplicate key value violates unique constraint "events_aggregate_seq_uq")',
    );
    // Tried again on a later pass: a failure in housekeeping does not end housekeeping.
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it('writes one line for the repairs a reconciliation made, and nothing when there were none', async () => {
    const lines: string[] = [];
    let passes = 0;
    const store: StorePieces = {
      reconcile: async () => {
        passes += 1;
        return passes === 1
          ? { parked_tasks: 2, released_agents: 1 }
          : { parked_tasks: 0, released_agents: 0 };
      },
      claimTask: async () => null,
      claimConversation: async () => null,
    };

    const runtime = runtimeWith(store, (line) => lines.push(line));
    await until(() => passes >= 3);
    await runtime.stop();

    expect(lines).toEqual([
      'agent runtime: reconciled 2 abandoned task(s) and released 1 agent(s)',
    ]);
  });

  it('sweeps for recently stalled work right after a start, and only long-stale work afterwards', async () => {
    const thresholds: number[] = [];
    const store: StorePieces = {
      reconcile: async (_tenantId, options) => {
        thresholds.push(options.staleBeforeMs);
        return { parked_tasks: 0, released_agents: 0 };
      },
      claimTask: async () => null,
      claimConversation: async () => null,
    };

    const runtime = runtimeWith(store, () => undefined);
    await until(() => thresholds.length >= 2);
    await runtime.stop();

    // Nothing of this process is in flight on the first pass, so a minute of silence is enough
    // to call work abandoned. Afterwards a turn may legitimately be slow, so only work that has
    // been silent longer than any turn can take is touched.
    expect(thresholds[0]).toBe(MINUTE_MS);
    expect(thresholds[1]).toBe(25 * MINUTE_MS);
  });

  it('stops polling once stopped', async () => {
    let passes = 0;
    const store: StorePieces = {
      reconcile: async () => {
        passes += 1;
        return { parked_tasks: 0, released_agents: 0 };
      },
      claimTask: async () => null,
      claimConversation: async () => null,
    };

    const runtime = runtimeWith(store, () => undefined);
    await until(() => passes >= 2);
    await runtime.stop();
    const atStop = passes;
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(passes).toBe(atStop);
  });
});
