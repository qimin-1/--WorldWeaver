/**
 * Model provider interface (WH-SPEC-001 §9.1).
 *
 * The gateway must hide vendor differences behind one contract. Two rules make this real
 * rather than aspirational:
 *
 *  1. **No provider special-cases outside its adapter.** Business code calls `generate()`
 *     and never branches on "if openai then …". Capability differences are declared in
 *     `ModelCapabilities`, and the gateway routes on those declarations (§9.1).
 *  2. **Unsupported means unsupported.** A provider that cannot do structured output
 *     returns a clear failure; it must never silently produce something that looks like a
 *     valid structure (§9.1: 不得静默模拟出容易误导的结构化结果).
 *
 * Cancellation and streaming are part of the base contract because the spec requires them
 * for every provider: a long generation must be cancellable from the control plane
 * (§46.2: 控制 API 不得与长模型请求共享阻塞线程).
 */

import type { Sensitivity } from '@world-harness/protocol';

/** What a provider can actually do. Declared, then trusted by the router. */
export interface ModelCapabilities {
  readonly streaming: boolean;
  readonly toolCalls: boolean;
  /** True when the provider can be constrained to emit schema-conforming JSON. */
  readonly structuredOutput: boolean;
  readonly vision: boolean;
  /** Maximum context window in tokens, when the provider publishes one. */
  readonly maxContextTokens: number | null;
  /** Maximum output tokens per request, when known. */
  readonly maxOutputTokens: number | null;
}

export const NO_CAPABILITIES: ModelCapabilities = {
  streaming: false,
  toolCalls: false,
  structuredOutput: false,
  vision: false,
  maxContextTokens: null,
  maxOutputTokens: null,
};

/** A tool the model may call. The schema is what the model sees — nothing more (§11.2). */
export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the arguments object. */
  readonly parameters: Record<string, unknown>;
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  /** Present on assistant messages that requested tools. */
  readonly tool_calls?: readonly ToolCall[];
  /** Present on tool messages: which call this answers. */
  readonly tool_call_id?: string;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

/** A structured-output requirement: a JSON Schema the response must satisfy. */
export interface StructuredOutputSpec {
  readonly name: string;
  readonly schema: Record<string, unknown>;
  readonly strict?: boolean;
}

export interface GenerateRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly structuredOutput?: StructuredOutputSpec;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  /** Wall-clock ceiling for the whole call, enforced by the gateway. */
  readonly timeoutMs?: number;
  /** Highest data sensitivity in this request; the router checks the profile first (§9.2). */
  readonly sensitivity: Sensitivity;
  /** Correlates the provider call with the task attempt and its usage row. */
  readonly requestId: string;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface GenerateResult {
  readonly content: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: Usage;
  readonly finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';
  /** Provider-reported model identifier; may differ from the requested alias. */
  readonly resolvedModel: string;
}

export type StreamChunk =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool_call'; readonly call: ToolCall }
  | { readonly kind: 'usage'; readonly usage: Usage }
  | { readonly kind: 'done'; readonly result: GenerateResult };

/**
 * The provider port. Adapters implement this; nothing else in the system may.
 *
 * A provider instance is stateless with respect to conversations — memory lives in the
 * world, not in the vendor SDK (§3.2: Agent 是身份, 模型是引擎).
 */
export interface ModelProvider {
  /** Stable slug, e.g. `deepseek`, `fake`. Used in routing and usage rows. */
  readonly slug: string;

  /** Which models this provider can serve right now. */
  listModels(): Promise<readonly string[]>;

  /** Declared capabilities for a model. Unknown models return NO_CAPABILITIES. */
  getCapabilities(model: string): ModelCapabilities;

  /** Cheap liveness probe. Must not consume quota or mutate state (§45.5). */
  health(): Promise<ProviderHealth>;

  /** One non-streaming completion. Must honour `request.timeoutMs`. */
  generate(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult>;

  /**
   * Stream a completion. Optional: providers that cannot stream must return
   * `streaming: false` from `getCapabilities`, and callers must fall back to `generate`.
   */
  stream?(
    request: GenerateRequest,
    signal: AbortSignal,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<GenerateResult>;

  /**
   * Estimate cost in minor currency units, or `null` when the provider cannot estimate.
   * Used for pre-flight budget checks; the ledger records actuals afterwards (§9.6).
   */
  estimateCost(request: GenerateRequest): number | null;

  /**
   * Actual cost of a completed call, in minor currency units.
   *
   * This is what the usage ledger records (§9.6: the ledger must reflect actual provider
   * usage, not the pre-flight guess). Providers that do not bill return `null`, and the
   * ledger stores "unknown" rather than inventing a number.
   */
  costFor?(usage: Usage, model: string): number | null;
}

export type ProviderHealthState = 'unknown' | 'healthy' | 'degraded' | 'unhealthy';

export interface ProviderHealth {
  readonly state: ProviderHealthState;
  readonly checkedAt: string;
  /** Why it is not healthy. Never contains credentials (§43.8). */
  readonly detail?: string;
}
