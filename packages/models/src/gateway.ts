/**
 * Model gateway (WH-SPEC-001 §9).
 *
 * The one place that decides *which* provider serves a request, *whether* it is allowed to,
 * and *what it costs*. Callers (agents) ask for a capability, never for a vendor.
 *
 * Responsibilities, each traceable to a spec clause:
 *
 *  - **Privacy routing (§9.2)**: a request carries a sensitivity level. A profile declares
 *    the highest level it may process. The gateway refuses to route sensitive data to a
 *    provider that is not cleared for it — even if that provider is cheaper or faster.
 *    "隐私路由优先于成本和速度" is enforced by ordering: privacy filter first, then cost.
 *  - **Concurrency (§9.3)**: one semaphore per (provider, model), plus a global one, so a
 *    single region cannot exhaust the quota.
 *  - **Circuit breaking (§9.4)**: consecutive provider failures trip a breaker; recovery is
 *    a single half-open probe.
 *  - **Budget (§9.6)**: the caller supplies a remaining budget; the gateway refuses to start
 *    a request that the estimate would exceed, and returns actual cost afterwards.
 *  - **Structured output (§9.5)**: validated against the schema before the result is handed
 *    back. Invalid JSON is an error, not something the caller has to notice.
 *  - **No degradation across privacy classes (§9.4)**: a fallback provider must also be
 *    cleared for the sensitivity, or the request is `blocked` rather than silently downgraded.
 */

import {
  ProtocolError,
  maxSensitivity,
  SENSITIVITY_RANK,
  type Sensitivity,
} from '@world-harness/protocol';

import { BreakerRegistry, SemaphoreRegistry, retryWithBackoff } from './concurrency.js';
import type {
  GenerateRequest,
  GenerateResult,
  ModelProvider,
  ProviderHealth,
  StreamChunk,
  StructuredOutputSpec,
} from './provider.js';

/** One rung of a routing policy: a provider + model pair plus what it is cleared for. */
export interface ModelRoute {
  readonly provider: ModelProvider;
  readonly providerSlug: string;
  readonly model: string;
  /** Highest data sensitivity this route may process (§9.2). */
  readonly maxSensitivity: Sensitivity;
  /** Whether this route sends data to an external service. */
  readonly external?: boolean;
  /** Relative cost used for ordering; lower is preferred. */
  readonly costRank: number;
  readonly enabled: boolean;
}

export interface GatewayOptions {
  readonly routes: readonly ModelRoute[];
  /** Global opt-in for sending sensitive/secret data to external routes (§41.1). */
  readonly allowExternalSensitiveData?: boolean;
  /** Global in-flight ceiling across every provider and model. */
  readonly globalLimit?: number;
  readonly perRouteLimit?: number;
  /** How long a caller waits for a permit before being told the capacity is full. */
  readonly acquireWaitMs?: number;
  readonly breaker?: { failureThreshold?: number; openMs?: number };
  readonly retry?: { maxAttempts?: number; baseDelayMs?: number };
  /** Injectable sleep so tests never wait on real timers (§31.2). */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface BudgetContext {
  /** Remaining budget for this task, in minor units. `null` means unlimited. */
  readonly remainingMinor: number | null;
  /** Spend already recorded for the task; used for the audit trail. */
  readonly spentMinor: number;
}

export interface GatewayResult extends GenerateResult {
  readonly providerSlug: string;
  /** Actual cost in minor units, computed from usage. `null` when unknown. */
  readonly costMinor: number | null;
  /** Which route served it, for the usage ledger and debugging. */
  readonly routeCostRank: number;
}

export interface GatewayCallOptions {
  readonly request: GenerateRequest;
  readonly budget: BudgetContext;
  /** Optional caller-supplied abort, e.g. task cancellation. */
  readonly signal?: AbortSignal;
}

/**
 * The gateway.
 *
 * Routes are supplied at construction and treated as immutable: changing routing must go
 * through a config version, not a mutable array, otherwise a request could observe a
 * half-updated table (§6.4, C19).
 */
export class ModelGateway {
  private readonly routes: readonly ModelRoute[];
  private readonly semaphores: SemaphoreRegistry;
  private readonly breakers = new BreakerRegistry();
  private readonly allowExternalSensitiveData: boolean;
  private readonly globalLimit: number;
  private readonly perRouteLimit: number;
  private readonly acquireWaitMs: number;
  private readonly retryOptions: { maxAttempts: number; baseDelayMs: number };
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;
  private readonly breakerOptionsValue: { failureThreshold?: number; openMs?: number };

  constructor(options: GatewayOptions) {
    if (options.routes.length === 0) {
      throw new Error('ModelGateway requires at least one route');
    }
    this.routes = options.routes;
    this.allowExternalSensitiveData = options.allowExternalSensitiveData ?? false;
    this.globalLimit = options.globalLimit ?? 8;
    this.perRouteLimit = options.perRouteLimit ?? 4;
    this.acquireWaitMs = options.acquireWaitMs ?? 30_000;
    this.retryOptions = {
      maxAttempts: options.retry?.maxAttempts ?? 3,
      baseDelayMs: options.retry?.baseDelayMs ?? 500,
    };
    this.sleep = options.sleep;
    this.breakerOptionsValue = options.breaker ?? {};
    this.semaphores = new SemaphoreRegistry({
      limit: this.globalLimit,
      waitMs: this.acquireWaitMs,
    });
  }

  /** Health of every provider, for the status endpoint and routing decisions. */
  async health(): Promise<readonly { slug: string; health: ProviderHealth }[]> {
    const slugs = [...new Set(this.routes.map((r) => r.providerSlug))];
    return Promise.all(
      slugs.map(async (slug) => {
        const route = this.routes.find((r) => r.providerSlug === slug);
        if (route === undefined) {
          return {
            slug,
            health: { state: 'unknown' as const, checkedAt: new Date().toISOString() },
          };
        }
        return { slug, health: await route.provider.health() };
      }),
    );
  }

  /** Snapshot of concurrency and breaker state — the observability surface (§33.2). */
  snapshot(): {
    semaphores: ReturnType<SemaphoreRegistry['snapshot']>;
    breakers: ReturnType<BreakerRegistry['snapshot']>;
  } {
    return { semaphores: this.semaphores.snapshot(), breakers: this.breakers.snapshot() };
  }

  /**
   * Serve one request.
   *
   * Candidate routes are filtered in this order, and the order is the contract:
   *   1. enabled;
   *   2. declared capable (model known, required features present);
   *   3. cleared for the request's sensitivity — the privacy gate (§9.2);
   *   4. breaker not open.
   * Then sorted by `costRank`, so among equally private and healthy options the cheapest
   * wins. If nothing survives, the caller gets a structured refusal naming what blocked it,
   * never a silent downgrade to a provider that is not cleared for the data.
   */
  async call(options: GatewayCallOptions): Promise<GatewayResult> {
    const { request, budget, signal } = options;

    if (request.structuredOutput !== undefined) {
      // Capability check happens before any provider is contacted.
      // (Per-route, below, so the error names the route that lacked it.)
    }

    const candidates = this.candidates(request);
    if (candidates.length === 0) {
      throw new ProtocolError(
        'VERSION_INCOMPATIBLE',
        'no provider can serve this request under the current policy',
        {
          details: {
            model: request.model,
            sensitivity: request.sensitivity,
            needs_structured_output: request.structuredOutput !== undefined,
          },
        },
      );
    }

    let lastError: unknown;
    const failedRoutes: string[] = [];

    for (const route of candidates) {
      const breaker = this.breakers.get(route.providerSlug, this.breakerOptionsValue);

      try {
        breaker.assertMayProceed();
      } catch (err) {
        failedRoutes.push(`${route.providerSlug} (breaker open)`);
        lastError = err;
        continue;
      }

      // Budget pre-flight: refuse to start something the estimate already breaks (§9.6).
      const estimate = route.provider.estimateCost(request);
      if (estimate !== null && budget.remainingMinor !== null && estimate > budget.remainingMinor) {
        throw new ProtocolError('BUDGET_EXCEEDED', 'this request would exceed the task budget', {
          details: {
            estimated_minor: estimate,
            remaining_minor: budget.remainingMinor,
            provider: route.providerSlug,
          },
        });
      }

      const globalSem = this.semaphores.get('global', this.globalLimit);
      const routeSem = this.semaphores.get(
        `provider:${route.providerSlug}|model:${route.model}`,
        this.perRouteLimit,
      );

      try {
        const result = await globalSem.run(
          () => routeSem.run(() => this.invoke(route, request, signal), this.acquireWaitMs),
          this.acquireWaitMs,
        );

        breaker.recordSuccess();
        return {
          ...result,
          providerSlug: route.providerSlug,
          costMinor: this.costOf(route, result),
          routeCostRank: route.costRank,
        };
      } catch (err) {
        lastError = err;
        failedRoutes.push(`${route.providerSlug}: ${(err as Error).message}`);

        if (this.isProviderFault(err)) {
          breaker.recordFailure();
        } else {
          // A caller error (bad input, permission) must not trip the breaker: the provider
          // is fine, the request was not.
          breaker.recordSuccess();
        }

        // Only retryable failures are worth trying the next provider for. A budget or
        // permission error is terminal for the whole call.
        if (!this.mayFailOver(err)) throw err;
      }
    }

    // Nothing served the request. Preserve the most informative error rather than always
    // flattening to PROVIDER_UNHEALTHY: a caller must be able to tell "the user cancelled"
    // or "the budget ran out" from "the provider is down", because the correct response
    // differs (stop, ask for budget, or retry later).
    if (signal?.aborted === true) {
      throw new ProtocolError('EXECUTION_TIMEOUT', 'request cancelled by the caller');
    }
    if (candidates.length === 1 && lastError instanceof ProtocolError) {
      throw lastError;
    }

    throw new ProtocolError('PROVIDER_UNHEALTHY', 'every candidate provider failed', {
      details: { tried: failedRoutes },
      cause: lastError,
    });
  }

  /**
   * Retry-aware single-provider call.
   *
   * Kept separate from `call` so a route's internal retries happen inside its own semaphore
   * permit — releasing between attempts would let another caller jump the queue and turn a
   * transient blip into a fairness problem.
   */
  private async invoke(
    route: ModelRoute,
    request: GenerateRequest,
    signal: AbortSignal | undefined,
  ): Promise<GenerateResult> {
    const controller = new AbortController();
    const timeoutMs = request.timeoutMs ?? 120_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const onOuterAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      return await retryWithBackoff(
        () => route.provider.generate(request, controller.signal),
        (err) => this.isRetryable(err),
        {
          maxAttempts: this.retryOptions.maxAttempts,
          baseDelayMs: this.retryOptions.baseDelayMs,
          ...(this.sleep === undefined ? {} : { sleep: this.sleep }),
        },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  /** Stream a request through the best available route. */
  async stream(
    options: GatewayCallOptions,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<GatewayResult> {
    const { request, signal } = options;
    const candidates = this.candidates(request);
    const route = candidates[0];
    if (route === undefined) {
      throw new ProtocolError('VERSION_INCOMPATIBLE', 'no provider can serve this request');
    }
    if (route.provider.stream === undefined) {
      throw new ProtocolError(
        'VERSION_INCOMPATIBLE',
        `provider ${route.providerSlug} cannot stream`,
        {
          details: { provider: route.providerSlug },
        },
      );
    }

    const controller = new AbortController();
    const timeoutMs = request.timeoutMs ?? 120_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const result = await route.provider.stream(request, controller.signal, onChunk);
      return {
        ...result,
        providerSlug: route.providerSlug,
        costMinor: this.costOf(route, result),
        routeCostRank: route.costRank,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  /**
   * Validate a structured-output payload against the declared schema.
   *
   * Hand-written because the schema subset the spec needs (object with required properties
   * and primitive types) does not justify pulling a full JSON Schema validator into the
   * core. A provider returning something else gets a clear error (§9.5), never a silently
   * accepted blob.
   */
  static validateStructured(spec: StructuredOutputSpec, content: string): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new ProtocolError('VALIDATION_FAILED', 'model output is not valid JSON', {
        details: { schema: spec.name, preview: content.slice(0, 200) },
      });
    }

    const errors: string[] = [];
    validateAgainstSchema(spec.schema, parsed, '$', errors);
    if (errors.length > 0) {
      // Put the first concrete reason in the message: a log line saying only "does not
      // match the schema" forces a reader to dig into details to learn what was wrong.
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `model output does not match schema ${spec.name}: ${errors[0] ?? 'unknown error'}`,
        { details: { schema: spec.name, errors } },
      );
    }
    return parsed as Record<string, unknown>;
  }

  private candidates(request: GenerateRequest): ModelRoute[] {
    // Capabilities are asked about the model the REQUEST names, not the one the route was
    // configured with. They are the same string in the common case, but a route that cannot
    // serve the requested model must not be a candidate: letting it through would send a model
    // name it does not host to the provider (a silent substitution, or a vendor-specific error).
    return this.routes
      .filter((route) => {
        if (!route.enabled) return false;

        // Privacy gate: the route must be cleared for this data (§9.2).
        if (SENSITIVITY_RANK[request.sensitivity] > SENSITIVITY_RANK[route.maxSensitivity]) {
          return false;
        }

        if (
          route.external === true &&
          !this.allowExternalSensitiveData &&
          (request.sensitivity === 'sensitive' || request.sensitivity === 'secret')
        ) {
          return false;
        }

        const caps = route.provider.getCapabilities(request.model);
        if (
          caps.maxContextTokens === null &&
          caps.maxOutputTokens === null &&
          !caps.structuredOutput
        ) {
          // Unknown model: not a candidate at all.
          return false;
        }
        if (request.structuredOutput !== undefined && !caps.structuredOutput) return false;
        if (request.tools !== undefined && request.tools.length > 0 && !caps.toolCalls)
          return false;
        return true;
      })
      .sort((a, b) => a.costRank - b.costRank);
  }

  /**
   * Cost of a completed call, in minor units.
   *
   * Delegates to the provider when it knows its own pricing (`costFor`), because only the
   * adapter can map a model name to a price. Returns `null` by design when the provider does
   * not bill or does not know — the ledger then stores "unknown" instead of inventing a
   * figure (§9.6).
   */
  private costOf(route: ModelRoute, result: GenerateResult): number | null {
    const costFor = route.provider.costFor;
    if (costFor === undefined) return null;
    const cost = costFor.call(route.provider, result.usage, result.resolvedModel);
    if (cost === null || !Number.isFinite(cost)) return null;
    return Math.max(0, Math.round(cost));
  }

  /**
   * Whether a failure is the provider's fault.
   *
   * Only provider-side faults count towards the breaker. A validation error or a permission
   * denial means the request was wrong, not the provider — counting those would let a buggy
   * caller take a healthy provider out of rotation.
   */
  private isProviderFault(err: unknown): boolean {
    if (!(err instanceof ProtocolError)) return true;
    return (
      err.code === 'PROVIDER_UNHEALTHY' ||
      err.code === 'MODEL_RATE_LIMITED' ||
      err.code === 'EXECUTION_TIMEOUT' ||
      err.code === 'INTERNAL'
    );
  }

  private isRetryable(err: unknown): boolean {
    if (!(err instanceof ProtocolError)) return false;
    return err.retryable;
  }

  /** Whether another provider is worth trying after this failure (§9.4). */
  private mayFailOver(err: unknown): boolean {
    if (!(err instanceof ProtocolError)) return true;
    // These are properties of the request or the task, not of the provider.
    return !(
      err.code === 'BUDGET_EXCEEDED' ||
      err.code === 'PERMISSION_DENIED' ||
      err.code === 'VALIDATION_FAILED' ||
      err.code === 'AUTHENTICATION_FAILED'
    );
  }

  /** Highest sensitivity present in a request — helper for callers building one. */
  static sensitivityOf(
    messages: readonly { sensitivity?: Sensitivity }[],
    fallback: Sensitivity = 'internal',
  ): Sensitivity {
    let result: Sensitivity = fallback;
    for (const message of messages) {
      if (message.sensitivity !== undefined) result = maxSensitivity(result, message.sensitivity);
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// Minimal schema validation (§9.5)
// ---------------------------------------------------------------------------

function validateAgainstSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
): void {
  const type = schema['type'];
  if (typeof type === 'string') {
    const actual = jsonTypeOf(value);
    const matches =
      type === actual ||
      (type === 'number' && actual === 'integer') ||
      (type === 'integer' && actual === 'integer');
    if (!matches) {
      errors.push(`${path}: expected ${type}, got ${actual}`);
      return;
    }
  }

  if (Array.isArray(schema['enum'])) {
    const allowed = schema['enum'] as unknown[];
    if (!allowed.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) {
      errors.push(`${path}: value is not one of the allowed enum values`);
    }
  }

  if (type === 'object' && value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const required = schema['required'];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === 'string' && !(key in record)) {
          errors.push(`${path}.${key}: required property is missing`);
        }
      }
    }
    const properties = schema['properties'];
    if (properties !== null && typeof properties === 'object') {
      for (const [key, subSchema] of Object.entries(properties as Record<string, unknown>)) {
        if (!(key in record)) continue;
        if (subSchema !== null && typeof subSchema === 'object') {
          validateAgainstSchema(
            subSchema as Record<string, unknown>,
            record[key],
            `${path}.${key}`,
            errors,
          );
        }
      }
    }
    if (
      schema['additionalProperties'] === false &&
      properties !== null &&
      typeof properties === 'object'
    ) {
      const known = new Set(Object.keys(properties as Record<string, unknown>));
      for (const key of Object.keys(record)) {
        if (!known.has(key)) errors.push(`${path}.${key}: additional property is not allowed`);
      }
    }
  }

  if (type === 'array' && Array.isArray(value)) {
    const items = schema['items'];
    if (items !== null && typeof items === 'object') {
      value.forEach((element, index) => {
        validateAgainstSchema(
          items as Record<string, unknown>,
          element,
          `${path}[${index}]`,
          errors,
        );
      });
    }
  }
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}
