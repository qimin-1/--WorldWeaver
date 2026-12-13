/**
 * Agent turn runtime (WH-SPEC-001 §8.3–§8.6, §11.2).
 *
 * One turn is the loop the rest of this package prepares for: assemble the context → call the
 * model with the tools the agent may see right now → run every tool call the model asked for →
 * feed the results back → repeat until the model answers without asking for a tool, a limit is
 * reached, or the caller stops the turn.
 *
 * Three properties are load-bearing:
 *
 *  - **The model never sees a tool it may not use.** `ToolKit.visibleTools` is filter #1 (§11.2):
 *    what is not in the list is not in the request.
 *  - **A refused tool call is a result, not a crash.** The refusal text goes back to the model so
 *    it can correct itself — "enter the region first", "that capability needs your approval".
 *    The turn only ends early for a model failure, a limit, or a stop.
 *  - **The loop is pure orchestration.** The gateway, the tools and the persistence are ports, so
 *    every path below is testable without a database or a network.
 *
 * A step is one model call plus the tool calls it asked for. `maxSteps` bounds a turn that keeps
 * asking for tools (§8.3 "停滞可见"); the bound is deliberately small because a turn that needs
 * more steps is a sign the task should be split, not that the limit should be raised.
 */

import type {
  ChatMessage,
  GatewayResult,
  ModelGateway,
  ToolCall,
  ToolSchema,
  Usage,
} from '@world-harness/models';
import { ProtocolError } from '@world-harness/protocol';

import { assembleContext, type AssembleInput } from './context.js';

/** What the model asked for and what came back, in order. */
export interface ToolCallRecord {
  readonly step: number;
  readonly callId: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly ok: boolean;
  /** Set when the call went through the tool gateway and has a durable operation. */
  readonly operationId: string | null;
  /** The catalogue capability the tool resolved to; null for a base tool. */
  readonly capability: string | null;
  readonly errorCode: string | null;
}

/** What one tool call told the model. */
export interface ToolRunResult {
  /** True only when the tool did what was asked. */
  readonly ok: boolean;
  /** Exactly what the model is told: a compact JSON document. */
  readonly content: string;
  readonly operationId?: string;
  readonly capability?: string;
  readonly errorCode?: string;
}

/**
 * The tools of one turn. Implemented by the composition root: base tools the centre owns, plus
 * the capabilities of the region the agent is currently present in.
 */
export interface ToolKit {
  /** The tools the agent may see right now (§11.2 filter #1). */
  visibleTools(): readonly ToolSchema[];
  /**
   * Run one tool call. Must not throw: a refusal or a failure is returned as a failed result so
   * the model learns why. The runtime still guards against a throw (see `runTool`), because a
   * tool that throws would leave the conversation half-fed.
   */
  run(call: ToolCall, context: { readonly step: number }): Promise<ToolRunResult>;
}

export interface TurnLimits {
  readonly maxSteps: number;
  readonly maxOutputTokens: number;
  readonly stepTimeoutMs: number;
}

/**
 * Defaults. `maxSteps` sits in the range the widely used agent loops settle on (OpenAI Agents SDK
 * defaults to 10 turns; Anthropic's agentic-loop guidance stops a turn after 10–20 tool uses;
 * LangGraph's default recursion limit is 25).
 */
export const DEFAULT_TURN_LIMITS: TurnLimits = {
  maxSteps: 12,
  maxOutputTokens: 2048,
  stepTimeoutMs: 120_000,
};

/** Why a turn was stopped from the outside. */
export type StopReason = 'global_stop' | 'cancel_requested' | 'agent_paused';

export type StepEvent =
  | { readonly kind: 'model_started'; readonly step: number }
  | {
      readonly kind: 'model_finished';
      readonly step: number;
      readonly traceId: string;
      readonly providerSlug: string;
      readonly model: string;
      readonly usage: Usage;
      readonly costMinor: number | null;
      readonly toolCalls: number;
    }
  | {
      readonly kind: 'model_failed';
      readonly step: number;
      readonly traceId: string;
      readonly errorCode: string;
      readonly message: string;
    }
  | { readonly kind: 'tool_started'; readonly step: number; readonly call: ToolCall }
  | {
      readonly kind: 'tool_finished';
      readonly step: number;
      readonly call: ToolCall;
      readonly result: ToolRunResult;
    };

export interface RuntimeDeps {
  readonly gateway: Pick<ModelGateway, 'call'>;
  readonly toolkit: ToolKit;
  readonly limits: TurnLimits;
  readonly model: string;
  /** Prefix of every model request id: one id per step, sortable, greppable in the usage ledger. */
  readonly tracePrefix: string;
  /** Remaining model budget in minor units; `null` means unlimited. */
  readonly remainingMinor: number | null;
  /**
   * Re-read before every model call. A budget fixed at the start of a turn would let a long
   * turn spend past its ceiling; asking again makes the limit a property of the task's
   * persisted counters, not of this process's memory.
   */
  readonly remainingBudget?: () => Promise<number | null>;
  /** Asked before every model call and every tool call. */
  readonly shouldStop?: () => Promise<StopReason | null>;
  readonly onEvent?: (event: StepEvent) => Promise<void>;
  /** Cancels an in-flight provider call, e.g. on process shutdown. */
  readonly signal?: AbortSignal;
}

export type TurnStatus = 'completed' | 'step_limit' | 'stopped' | 'failed';

export interface TurnResult {
  readonly status: TurnStatus;
  readonly stopReason: StopReason | null;
  /** The model's last answer without tool calls; empty when the turn never reached one. */
  readonly finalText: string;
  readonly steps: number;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly usage: Usage;
  readonly error: { readonly code: string; readonly message: string } | null;
  /** True when the final answer was cut off by `maxOutputTokens`. */
  readonly truncated: boolean;
}

function errorCode(err: unknown): string {
  return err instanceof ProtocolError ? err.code : 'INTERNAL';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run one tool call without letting an exception escape.
 *
 * A tool kit is required to return failures as results; a throw is a defect in the kit, and the
 * honest handling is a failed result the model can see — not an aborted turn that leaves the
 * conversation with unanswered tool calls.
 */
export async function runTool(
  toolkit: ToolKit,
  call: ToolCall,
  step: number,
): Promise<ToolRunResult> {
  try {
    return await toolkit.run(call, { step });
  } catch (err) {
    return {
      ok: false,
      content: JSON.stringify({
        ok: false,
        error: { code: errorCode(err), message: errorMessage(err) },
      }),
      errorCode: errorCode(err),
    };
  }
}

/**
 * What a turn assembles its context from.
 *
 * A function is re-read before every model call. That is how a fact that changes during the turn
 * reaches the model on the next step instead of being frozen at the first one: entering a region
 * adds that region's tools and names it in the prompt.
 */
export type TurnInputSource = AssembleInput | (() => AssembleInput);

/**
 * Run one agent turn.
 *
 * `input` is the input `assembleContext` takes, or a function returning it. Either way `tools` is
 * ignored: the tool list comes from the kit, so the request can never carry a tool the kit did not
 * offer.
 */
export async function runAgentTurn(deps: RuntimeDeps, input: TurnInputSource): Promise<TurnResult> {
  const messages: ChatMessage[] = [];
  const records: ToolCallRecord[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let finalText = '';
  let truncated = false;
  let steps = 0;

  const emit = (event: StepEvent): Promise<void> => deps.onEvent?.(event) ?? Promise.resolve();

  const outcome = (
    status: TurnStatus,
    stopReason: StopReason | null = null,
    error: TurnResult['error'] | null = null,
  ): TurnResult => ({
    status,
    stopReason,
    finalText,
    steps,
    toolCalls: records,
    usage: { inputTokens, outputTokens },
    error,
    truncated,
  });

  for (;;) {
    const stop = (await deps.shouldStop?.()) ?? null;
    if (stop !== null) return outcome('stopped', stop);
    if (steps >= deps.limits.maxSteps) return outcome('step_limit');

    steps += 1;
    const traceId = `${deps.tracePrefix}:${steps}`;
    await emit({ kind: 'model_started', step: steps });

    // Re-assembled every step. The conversation itself (history, user message, tool results) is
    // kept; only the system message is replaced, so its tool list and the request's `tools`
    // always describe the same set.
    const base = typeof input === 'function' ? input() : input;
    const assembled = assembleContext({ ...base, tools: deps.toolkit.visibleTools() });
    if (messages.length === 0) messages.push(...assembled.messages);
    else messages[0] = assembled.messages[0]!;

    let result: GatewayResult;
    // A budget that was never refreshed would let a long turn spend past its ceiling, so the
    // persisted remaining amount is asked for again before every call.
    const remainingMinor =
      deps.remainingBudget === undefined ? deps.remainingMinor : await deps.remainingBudget();
    try {
      result = await deps.gateway.call({
        request: {
          model: deps.model,
          requestId: traceId,
          sensitivity: assembled.sensitivity,
          // A copy: the request is a snapshot of what the model was shown, not a live view of a
          // list the next step will extend.
          messages: [...messages],
          ...(assembled.tools.length === 0 ? {} : { tools: assembled.tools }),
          maxOutputTokens: deps.limits.maxOutputTokens,
          timeoutMs: deps.limits.stepTimeoutMs,
        },
        budget: { remainingMinor, spentMinor: 0 },
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      });
    } catch (err) {
      const code = errorCode(err);
      const message = errorMessage(err);
      await emit({ kind: 'model_failed', step: steps, traceId, errorCode: code, message });
      return outcome('failed', null, { code, message });
    }

    inputTokens += result.usage.inputTokens;
    outputTokens += result.usage.outputTokens;
    await emit({
      kind: 'model_finished',
      step: steps,
      traceId,
      providerSlug: result.providerSlug,
      model: result.resolvedModel,
      usage: result.usage,
      costMinor: result.costMinor,
      toolCalls: result.toolCalls.length,
    });

    if (result.toolCalls.length === 0) {
      finalText = result.content.trim();
      truncated = result.finishReason === 'length';
      return outcome('completed');
    }

    messages.push({ role: 'assistant', content: result.content, tool_calls: result.toolCalls });

    for (const call of result.toolCalls) {
      const stopMidway = (await deps.shouldStop?.()) ?? null;
      if (stopMidway !== null) {
        // Tool calls are left unanswered, which is only safe because no model call follows.
        return outcome('stopped', stopMidway);
      }
      await emit({ kind: 'tool_started', step: steps, call });
      const ran = await runTool(deps.toolkit, call, steps);
      await emit({ kind: 'tool_finished', step: steps, call, result: ran });
      records.push({
        step: steps,
        callId: call.id,
        name: call.name,
        arguments: call.arguments,
        ok: ran.ok,
        operationId: ran.operationId ?? null,
        capability: ran.capability ?? null,
        errorCode: ran.errorCode ?? null,
      });
      messages.push({ role: 'tool', tool_call_id: call.id, content: ran.content });
    }
  }
}
