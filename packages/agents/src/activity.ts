/**
 * Agent turn gate (WH-SPEC-001 §8.4; acceptance AG-04).
 *
 * The rule the spec states as a cost guarantee: **an idle or sleeping NPC must not call a model
 * just because time passed.** Heartbeats and timers are liveness/scheduling signals; they are not
 * work. Only a real trigger — a user message, an assigned task, or a tool result the agent is
 * waiting on — may start a turn.
 *
 * This module is the single place that decides, so a future scheduler cannot accidentally poll
 * every NPC once a minute and quietly burn the budget. `runTurnIfWarranted` is the only path that
 * touches the gateway, and it consults `decidesModelCall` first.
 */

import type { GatewayResult, GenerateRequest, ModelGateway } from '@world-harness/models';
import { ProtocolError } from '@world-harness/protocol';

import type { AgentStatus } from './definition.js';

export const AGENT_TRIGGERS = [
  'heartbeat',
  'timer',
  'user_message',
  'task_assigned',
  'tool_result',
] as const;

export type AgentTrigger = (typeof AGENT_TRIGGERS)[number];

/**
 * May this (status, trigger) pair start a model turn?
 *
 * Deliberately conservative: an unknown combination returns false. A new trigger added without
 * thinking about cost should silence the agent, not spend money.
 */
export function decidesModelCall(status: AgentStatus, trigger: AgentTrigger): boolean {
  switch (status) {
    // No work and no audience: only a real inbound trigger may wake the agent.
    case 'sleeping':
    case 'idle':
    case 'active':
      return trigger === 'user_message' || trigger === 'task_assigned';

    // The agent asked a question; the answer is the reason to continue.
    case 'waiting_input':
      return trigger === 'user_message';

    // A tool returned: the step continues from there. A heartbeat is still not work.
    case 'waiting_tool':
    case 'executing':
      return trigger === 'tool_result' || trigger === 'user_message';

    // Reasoning/verification continue on their own result, never on a timer.
    case 'reasoning':
    case 'verifying':
      return trigger === 'tool_result';

    // Paused accepts no new work; approval is decided by the control plane, not by poking the
    // model; blocked waits on a dependency; queued has a dispatcher; and drafts, activations,
    // failures and dead instances have nothing to say.
    case 'paused':
    case 'waiting_approval':
    case 'blocked':
    case 'queued':
    case 'draft':
    case 'activating':
    case 'failed':
    case 'terminated':
    case 'archived':
      return false;

    default: {
      // Exhaustiveness without a runtime dependency on the enum's current size.
      const unreachable: never = status;
      throw new ProtocolError('VALIDATION_FAILED', `unknown agent status ${String(unreachable)}`);
    }
  }
}

export interface TurnDeps {
  readonly gateway: ModelGateway;
}

export interface TurnInput {
  readonly status: AgentStatus;
  readonly trigger: AgentTrigger;
  readonly request: GenerateRequest;
  readonly budget: { readonly remainingMinor: number | null; readonly spentMinor: number };
}

export type TurnOutcome =
  | { readonly called: false; readonly reason: string }
  | { readonly called: true; readonly result: GatewayResult };

/**
 * Run a model turn only if the gate allows it.
 *
 * `request` is built lazily by the caller? No — building it is cheap, but the gateway call is not;
 * the gate runs before the gateway is touched at all, which is what makes the "zero calls" claim
 * testable with a counting provider.
 */
export async function runTurnIfWarranted(deps: TurnDeps, input: TurnInput): Promise<TurnOutcome> {
  if (!decidesModelCall(input.status, input.trigger)) {
    return { called: false, reason: `${input.status} does not act on ${input.trigger}` };
  }

  const result = await deps.gateway.call({ request: input.request, budget: input.budget });
  return { called: true, result };
}
