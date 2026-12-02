/**
 * Deterministic fake provider (WH-SPEC-001 §31.5, §48.1 WP-00-05).
 *
 * Why this exists and why it is not "just a mock": the spec requires that the whole core
 * loop is testable without any real model, real phone or real payment. That means the fake
 * must be able to produce every shape the real world produces — including the bad ones:
 *
 *   - a normal completion
 *   - a tool call (so the tool gateway can be tested)
 *   - structured output that is valid, and structured output that is INVALID JSON
 *   - a rate-limit error, so backoff and circuit breaking can be exercised
 *   - a timeout / abort, so cancellation paths run
 *   - a truncated response (`finishReason: 'length'`)
 *   - a permission-escalation attempt: the model returns a tool it was never given
 *
 * Scripted behaviour is keyed by request, so a test states exactly what the "model" does
 * next. It is deterministic and needs no network.
 */

import { ProtocolError, type Sensitivity } from '@world-harness/protocol';

import type {
  GenerateRequest,
  GenerateResult,
  ModelCapabilities,
  ModelProvider,
  ProviderHealth,
  StreamChunk,
  ToolCall,
} from './provider.js';

/** One scripted response. `error` short-circuits to a throw. */
export type ScriptedResponse =
  | {
      readonly kind: 'text';
      readonly content: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly finish?: GenerateResult['finishReason'];
    }
  | {
      readonly kind: 'tool_call';
      readonly calls: readonly ToolCall[];
      readonly content?: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
    }
  | {
      readonly kind: 'json';
      readonly payload: unknown;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
    }
  | {
      readonly kind: 'raw';
      readonly content: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
    }
  | {
      readonly kind: 'error';
      readonly code:
        | 'MODEL_RATE_LIMITED'
        | 'EXECUTION_TIMEOUT'
        | 'PROVIDER_UNHEALTHY'
        | 'PERMISSION_DENIED'
        | 'AUTHENTICATION_FAILED'
        | 'VALIDATION_FAILED'
        | 'INTERNAL';
      readonly message: string;
      readonly retryAfterMs?: number;
    }
  | { readonly kind: 'hang' };

export interface FakeProviderOptions {
  readonly slug?: string;
  readonly capabilities?: Partial<ModelCapabilities>;
  readonly models?: readonly string[];
  /** Cost in minor units per 1k tokens, used by estimateCost. */
  readonly costPer1kInput?: number;
  readonly costPer1kOutput?: number;
  /** When true, an exhausted script throws instead of answering "ok". */
  readonly strict?: boolean;
}

const DEFAULT_CAPABILITIES: ModelCapabilities = {
  streaming: true,
  toolCalls: true,
  structuredOutput: true,
  vision: false,
  maxContextTokens: 128_000,
  maxOutputTokens: 8_192,
};

/**
 * A provider whose behaviour the test dictates.
 *
 * Queued scripts are consumed in order. Two behaviours matter for correctness of tests:
 *
 *  - When the queue is EMPTY the provider answers with a neutral text completion, so an
 *    incidental extra call does not hang a suite.
 *  - `strict` mode disables that: an exhausted queue throws instead. Use it in any test
 *    that asserts on retry counts, because the lenient default would let a retried request
 *    silently succeed and hide the retry.
 */
export class FakeProvider implements ModelProvider {
  readonly slug: string;

  private readonly capabilities: ModelCapabilities;
  private readonly models: readonly string[];
  private readonly costPer1kInput: number;
  private readonly costPer1kOutput: number;
  private strict: boolean;

  private queue: ScriptedResponse[] = [];
  private readonly calls: GenerateRequest[] = [];
  private healthState: ProviderHealth['state'] = 'healthy';

  constructor(options: FakeProviderOptions = {}) {
    this.slug = options.slug ?? 'fake';
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
    this.models = options.models ?? ['fake-small', 'fake-large'];
    this.costPer1kInput = options.costPer1kInput ?? 1;
    this.costPer1kOutput = options.costPer1kOutput ?? 2;
    this.strict = options.strict ?? false;
  }

  /** Queue responses; they are consumed in order. */
  script(...responses: ScriptedResponse[]): this {
    this.queue.push(...responses);
    return this;
  }

  /** Fail instead of answering "ok" once the script is exhausted (see the class note). */
  setStrict(strict = true): this {
    this.strict = strict;
    return this;
  }

  /** Every request this provider received, in order. */
  received(): readonly GenerateRequest[] {
    return this.calls;
  }

  setHealth(state: ProviderHealth['state']): void {
    this.healthState = state;
  }

  async listModels(): Promise<readonly string[]> {
    return this.models;
  }

  getCapabilities(model: string): ModelCapabilities {
    return this.models.includes(model)
      ? this.capabilities
      : {
          streaming: false,
          toolCalls: false,
          structuredOutput: false,
          vision: false,
          maxContextTokens: null,
          maxOutputTokens: null,
        };
  }

  async health(): Promise<ProviderHealth> {
    return {
      state: this.healthState,
      checkedAt: new Date().toISOString(),
    };
  }

  estimateCost(request: GenerateRequest): number {
    // Rough: assume one token per four characters, output half of input.
    const inputTokens = Math.ceil(
      request.messages.reduce((sum, m) => sum + m.content.length, 0) / 4,
    );
    const outputTokens = Math.ceil(inputTokens / 2);
    return (
      (inputTokens / 1000) * this.costPer1kInput + (outputTokens / 1000) * this.costPer1kOutput
    );
  }

  /**
   * Actual cost from reported usage.
   *
   * The fake bills like a real token-priced provider so budget and ledger tests exercise the
   * same arithmetic the production adapter uses, rather than a special test-only path.
   */
  costFor(usage: { inputTokens: number; outputTokens: number }, _model: string): number {
    return (
      (usage.inputTokens / 1000) * this.costPer1kInput +
      (usage.outputTokens / 1000) * this.costPer1kOutput
    );
  }

  async generate(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult> {
    this.calls.push(request);

    // Honour the request timeout the same way a real adapter must (§9.4).
    if (signal.aborted) {
      throw new ProtocolError('EXECUTION_TIMEOUT', 'request aborted before start');
    }

    const queued = this.queue.shift();
    if (queued === undefined && this.strict) {
      throw new ProtocolError(
        'INTERNAL',
        `FakeProvider(${this.slug}): script exhausted after ${this.calls.length} calls`,
      );
    }
    const scripted: ScriptedResponse = queued ?? {
      kind: 'text',
      content: 'ok',
    };

    if (scripted.kind === 'error') {
      throw new ProtocolError(scripted.code, scripted.message, {
        ...(scripted.retryAfterMs === undefined ? {} : { retryAfterMs: scripted.retryAfterMs }),
      });
    }

    if (scripted.kind === 'hang') {
      return new Promise<GenerateResult>((_resolve, reject) => {
        const onAbort = (): void => {
          reject(new ProtocolError('EXECUTION_TIMEOUT', 'request aborted while waiting'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    if (scripted.kind === 'tool_call') {
      return {
        content: scripted.content ?? '',
        toolCalls: scripted.calls,
        usage: {
          inputTokens: scripted.inputTokens ?? this.estimateInput(request),
          outputTokens: scripted.outputTokens ?? 32,
        },
        finishReason: 'tool_calls',
        resolvedModel: request.model,
      };
    }

    if (scripted.kind === 'json') {
      return {
        content: JSON.stringify(scripted.payload),
        toolCalls: [],
        usage: {
          inputTokens: scripted.inputTokens ?? this.estimateInput(request),
          outputTokens: scripted.outputTokens ?? 64,
        },
        finishReason: 'stop',
        resolvedModel: request.model,
      };
    }

    if (scripted.kind === 'raw') {
      return {
        content: scripted.content,
        toolCalls: [],
        usage: {
          inputTokens: scripted.inputTokens ?? this.estimateInput(request),
          outputTokens: scripted.outputTokens ?? 32,
        },
        finishReason: 'stop',
        resolvedModel: request.model,
      };
    }

    return {
      content: scripted.content,
      toolCalls: [],
      usage: {
        inputTokens: scripted.inputTokens ?? this.estimateInput(request),
        outputTokens: scripted.outputTokens ?? 32,
      },
      finishReason: scripted.finish ?? 'stop',
      resolvedModel: request.model,
    };
  }

  async stream(
    request: GenerateRequest,
    signal: AbortSignal,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<GenerateResult> {
    const result = await this.generate(request, signal);
    // Emit text in small pieces so streaming consumers see a realistic sequence.
    const pieces = result.content.match(/.{1,16}/gs) ?? [];
    for (const piece of pieces) {
      if (signal.aborted) {
        throw new ProtocolError('EXECUTION_TIMEOUT', 'aborted mid-stream');
      }
      onChunk({ kind: 'text', text: piece });
    }
    for (const call of result.toolCalls) onChunk({ kind: 'tool_call', call });
    onChunk({ kind: 'usage', usage: result.usage });
    onChunk({ kind: 'done', result });
    return result;
  }

  private estimateInput(request: GenerateRequest): number {
    return Math.ceil(request.messages.reduce((sum, m) => sum + m.content.length, 0) / 4);
  }
}

/** Convenience: a provider that always fails, for circuit-breaker tests. */
export class AlwaysFailingProvider implements ModelProvider {
  readonly slug = 'always-failing';
  private attempts = 0;

  getAttempts(): number {
    return this.attempts;
  }

  async listModels(): Promise<readonly string[]> {
    return ['broken'];
  }

  getCapabilities(): ModelCapabilities {
    return DEFAULT_CAPABILITIES;
  }

  async health(): Promise<ProviderHealth> {
    return { state: 'unhealthy', checkedAt: new Date().toISOString(), detail: 'always fails' };
  }

  estimateCost(): null {
    return null;
  }

  generate(): Promise<GenerateResult> {
    this.attempts += 1;
    return Promise.reject(new ProtocolError('PROVIDER_UNHEALTHY', 'provider is down'));
  }
}

/** A provider that cannot do structured output, to prove the gateway refuses politely. */
export class NoStructuredOutputProvider extends FakeProvider {
  constructor() {
    super({
      slug: 'no-structured',
      capabilities: { structuredOutput: false, streaming: false, toolCalls: true },
    });
  }
}

/** Sensitivity of a fake request, used by routing tests. */
export function requestWithSensitivity(sensitivity: Sensitivity): Partial<GenerateRequest> {
  return { sensitivity };
}
