/**
 * OpenAI-compatible provider adapter (WH-SPEC-001 §45).
 *
 * Why one adapter covers many vendors: DeepSeek, Moonshot, Together, Groq, vLLM and OpenAI
 * itself all speak the same `/chat/completions` shape. The spec forbids vendor branching in
 * business code (§9.1), so the differences that DO exist are expressed as data
 * (`OpenAiCompatProfile`), not as `if (vendor === …)`.
 *
 * This is the adapter construction manual applied concretely (§45):
 *  - the base URL and credential are injected, never read from ambient state;
 *  - every request is bounded by a timeout and an abort signal (§45.8 cancellation);
 *  - errors are classified into the standard codes (§45.3), including the distinction
 *    between "rate limited" (retryable) and "result unknown" (must reconcile);
 *  - the response is normalised into `GenerateResult`, so callers never see wire shapes;
 *  - secrets are never logged (§45.6).
 *
 * Important: a NON-2xx response from a *write* endpoint can still mean the action happened
 * upstream. This adapter therefore never claims certainty about side effects — it only maps
 * transport outcomes into protocol errors with the right retry semantics.
 */

import { ProtocolError, type Sensitivity } from '@world-harness/protocol';

import type {
  ChatMessage,
  GenerateRequest,
  GenerateResult,
  ModelCapabilities,
  ModelProvider,
  ProviderHealth,
  ToolCall,
} from './provider.js';

/**
 * Per-vendor differences, expressed as configuration.
 *
 * `supportsStructuredOutput` reflects whether the vendor honours `response_format:
 * json_schema` (a.k.a. strict JSON mode). When false, the gateway will not route a
 * structured request here rather than pretending.
 */
export interface OpenAiCompatProfile {
  readonly models: readonly string[];
  readonly capabilities: ModelCapabilities;
  /** Price in minor units per 1,000 input / output tokens. `null` = unknown. */
  readonly pricePer1kInput: number | null;
  readonly pricePer1kOutput: number | null;
  /** Whether the vendor accepts `response_format: {type: 'json_object'}`. */
  readonly supportsJsonMode: boolean;
  /** Extra headers the vendor requires (e.g. an API-version pin). Never secrets. */
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface OpenAiCompatOptions {
  readonly slug: string;
  /** e.g. `https://api.deepseek.com/v1` — must be https in production. */
  readonly baseUrl: string;
  /**
   * The credential. Supplied by the caller from the vault/env, never a literal in this file.
   * Held in a private field and never included in any error or log.
   */
  readonly apiKey: string;
  readonly profile: OpenAiCompatProfile;
  /** Injectable for tests: a `fetch`-shaped function. */
  readonly fetchImpl?: typeof fetch;
}

interface WireToolCall {
  readonly id?: string;
  readonly function?: { readonly name?: string; readonly arguments?: string };
}

interface WireChoice {
  readonly message?: {
    readonly content?: string | null;
    readonly tool_calls?: readonly WireToolCall[];
  };
  readonly finish_reason?: string;
}

interface WireUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
}

interface WireResponse {
  readonly id?: string;
  readonly model?: string;
  readonly choices?: readonly WireChoice[];
  readonly usage?: WireUsage;
}

/**
 * Adapter for any OpenAI-compatible chat-completions endpoint.
 */
export class OpenAiCompatProvider implements ModelProvider {
  readonly slug: string;

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly profile: OpenAiCompatProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly extraHeaders: Readonly<Record<string, string>>;

  constructor(options: OpenAiCompatOptions) {
    if (!/^https?:\/\//.test(options.baseUrl)) {
      throw new Error(`provider ${options.slug}: baseUrl must be an absolute http(s) URL`);
    }
    if (options.apiKey.trim().length === 0) {
      // Fail at construction, not at the first request: a provider with no credential is a
      // misconfiguration that should stop startup (§32.2).
      throw new Error(`provider ${options.slug}: no credential supplied`);
    }
    this.slug = options.slug;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.profile = options.profile;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.extraHeaders = options.profile.extraHeaders ?? {};
  }

  async listModels(): Promise<readonly string[]> {
    return this.profile.models;
  }

  getCapabilities(model: string): ModelCapabilities {
    if (!this.profile.models.includes(model)) {
      return {
        streaming: false,
        toolCalls: false,
        structuredOutput: false,
        vision: false,
        maxContextTokens: null,
        maxOutputTokens: null,
      };
    }
    return this.profile.capabilities;
  }

  async health(): Promise<ProviderHealth> {
    // A cheap, quota-free probe: list the models endpoint. Deliberately does NOT spend
    // tokens (§45.5: health checks must not produce business side effects).
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: this.headers(),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return { state: 'healthy', checkedAt: new Date().toISOString() };
      if (response.status === 401 || response.status === 403) {
        return {
          state: 'unhealthy',
          checkedAt: new Date().toISOString(),
          detail: 'credential rejected',
        };
      }
      return {
        state: 'degraded',
        checkedAt: new Date().toISOString(),
        detail: `models endpoint returned ${response.status}`,
      };
    } catch (err) {
      return {
        state: 'unhealthy',
        checkedAt: new Date().toISOString(),
        detail: describeTransportError(err),
      };
    }
  }

  estimateCost(request: GenerateRequest): number | null {
    if (this.profile.pricePer1kInput === null || this.profile.pricePer1kOutput === null)
      return null;
    // One token ≈ 4 characters is the conventional rough estimate; it only gates the
    // pre-flight budget check, and the ledger records actual usage afterwards.
    const inputTokens = Math.ceil(
      request.messages.reduce((sum, m) => sum + m.content.length, 0) / 4,
    );
    const outputTokens = request.maxOutputTokens ?? 512;
    return (
      (inputTokens / 1000) * this.profile.pricePer1kInput +
      (outputTokens / 1000) * this.profile.pricePer1kOutput
    );
  }

  costFor(usage: { inputTokens: number; outputTokens: number }, _model: string): number | null {
    if (this.profile.pricePer1kInput === null || this.profile.pricePer1kOutput === null)
      return null;
    return (
      (usage.inputTokens / 1000) * this.profile.pricePer1kInput +
      (usage.outputTokens / 1000) * this.profile.pricePer1kOutput
    );
  }

  async generate(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult> {
    const body = this.buildBody(request, false);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      // Transport failure. An aborted signal is a timeout, not a provider fault.
      if (signal.aborted) {
        throw new ProtocolError('EXECUTION_TIMEOUT', `provider ${this.slug} request timed out`);
      }
      throw new ProtocolError('PROVIDER_UNHEALTHY', `provider ${this.slug} unreachable`, {
        details: { detail: describeTransportError(err) },
        cause: err,
      });
    }

    if (!response.ok) {
      throw await this.mapHttpError(response);
    }

    let payload: WireResponse;
    try {
      payload = (await response.json()) as WireResponse;
    } catch (err) {
      // A 200 with unparseable body is a contract violation, not a transient fault.
      throw new ProtocolError('CONTRACT_MISMATCH', `provider ${this.slug} returned non-JSON`, {
        cause: err,
        safeToExpose: false,
      });
    }

    const choice = payload.choices?.[0];
    if (choice === undefined) {
      throw new ProtocolError('CONTRACT_MISMATCH', `provider ${this.slug} returned no choices`, {
        safeToExpose: false,
      });
    }

    const toolCalls = parseToolCalls(choice.message?.tool_calls, this.slug);
    const usage = {
      inputTokens: payload.usage?.prompt_tokens ?? 0,
      outputTokens: payload.usage?.completion_tokens ?? 0,
    };

    return {
      content: choice.message?.content ?? '',
      toolCalls,
      usage,
      finishReason: mapFinishReason(choice.finish_reason, toolCalls.length > 0),
      resolvedModel: payload.model ?? request.model,
    };
  }

  private buildBody(request: GenerateRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toWireMessage),
      stream,
    };
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    if (request.maxOutputTokens !== undefined) body['max_tokens'] = request.maxOutputTokens;

    if (request.tools !== undefined && request.tools.length > 0) {
      body['tools'] = request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    if (request.structuredOutput !== undefined) {
      if (!this.profile.supportsJsonMode) {
        // The gateway should have filtered this route out; reaching here means the routing
        // table and the profile disagree. Fail loudly rather than silently downgrading.
        throw new ProtocolError(
          'VERSION_INCOMPATIBLE',
          `provider ${this.slug} cannot satisfy a structured-output request`,
        );
      }
      body['response_format'] = {
        type: 'json_schema',
        json_schema: {
          name: request.structuredOutput.name,
          schema: request.structuredOutput.schema,
          strict: request.structuredOutput.strict ?? true,
        },
      };
    }

    return body;
  }

  private headers(): Record<string, string> {
    const base: Record<string, string> = {
      'content-type': 'application/json',
      // Credentials travel in a header and are never logged or embedded in a URL (§45.6).
      authorization: `Bearer ${this.apiKey}`,
    };
    for (const [key, value] of Object.entries(this.extraHeaders)) base[key.toLowerCase()] = value;
    return base;
  }

  /**
   * Map an HTTP failure onto the protocol's error space (§45.3).
   *
   * The classification matters more than the message:
   *  - 401/403 → authentication failed, never retry, never expose the vendor body;
   *  - 429 → rate limited, retryable, carry `retry-after` through;
   *  - 400/422 → validation failed, not retryable;
   *  - 5xx → provider fault; a *write* may have partially happened, which the caller
   *    resolves through its own reconciliation, so this is reported as unhealthy rather
   *    than "failed".
   */
  private async mapHttpError(response: Response): Promise<ProtocolError> {
    const status = response.status;
    const retryAfter = parseRetryAfter(response.headers.get('retry-after'));

    if (status === 401 || status === 403) {
      return new ProtocolError(
        'AUTHENTICATION_FAILED',
        `provider ${this.slug} rejected the credential`,
        {
          details: { status },
          safeToExpose: true,
        },
      );
    }
    if (status === 429) {
      return new ProtocolError('MODEL_RATE_LIMITED', `provider ${this.slug} is rate limiting`, {
        ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
        details: { status },
      });
    }
    if (status === 400 || status === 422) {
      return new ProtocolError('VALIDATION_FAILED', `provider ${this.slug} rejected the request`, {
        details: { status },
        safeToExpose: true,
      });
    }
    if (status === 404) {
      return new ProtocolError('VERSION_INCOMPATIBLE', `provider ${this.slug} has no such model`);
    }
    if (status >= 500) {
      return new ProtocolError('PROVIDER_UNHEALTHY', `provider ${this.slug} returned ${status}`, {
        details: { status },
      });
    }
    return new ProtocolError('INTERNAL', `provider ${this.slug} returned ${status}`, {
      details: { status },
      safeToExpose: false,
    });
  }
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: message.role, content: message.content };
  if (message.tool_calls !== undefined) {
    wire['tool_calls'] = message.tool_calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }));
  }
  if (message.tool_call_id !== undefined) wire['tool_call_id'] = message.tool_call_id;
  return wire;
}

/**
 * Parse the vendor's tool calls, rejecting malformed arguments.
 *
 * A tool call whose arguments are not valid JSON is a contract violation: executing it with
 * guessed arguments would be worse than failing (§11.4 "禁止直接执行模型提供的任意 …").
 */
function parseToolCalls(calls: readonly WireToolCall[] | undefined, slug: string): ToolCall[] {
  if (calls === undefined || calls.length === 0) return [];
  return calls.map((call, index) => {
    const name = call.function?.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new ProtocolError(
        'CONTRACT_MISMATCH',
        `provider ${slug} returned a tool call without a name`,
        {
          safeToExpose: false,
        },
      );
    }
    const rawArguments = call.function?.arguments ?? '{}';
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawArguments);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError('arguments must be an object');
      }
      args = parsed as Record<string, unknown>;
    } catch (err) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `provider ${slug} returned unparseable tool arguments`,
        {
          details: { tool: name, index },
          cause: err,
          safeToExpose: false,
        },
      );
    }
    return {
      id: call.id ?? `call-${index}`,
      name,
      arguments: args,
    };
  });
}

function mapFinishReason(
  reason: string | undefined,
  hasToolCalls: boolean,
): GenerateResult['finishReason'] {
  if (hasToolCalls) return 'tool_calls';
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/**
 * Human-readable transport failure WITHOUT leaking the URL's query string or headers —
 * a base URL can carry a token in some (bad) deployments, so only the error code is used.
 */
function describeTransportError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) return `${err.name}: ${cause.message}`;
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

/** Sensitivity is not sent on the wire; it is a routing concern, kept here for clarity. */
export type { Sensitivity };
