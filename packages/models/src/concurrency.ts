/**
 * Concurrency, rate limiting and circuit breaking (WH-SPEC-001 §9.3, §9.4).
 *
 * The spec's requirements, and what each one forces here:
 *
 *  - "并发控制至少按以下维度分别限制：API Key、提供方、模型、Tenant、Agent、任务类型和全局"
 *    → a `SemaphoreRegistry` keyed by arbitrary dimension strings, so a caller can gate on
 *      any tuple without new code.
 *  - "使用信号量和持久配额记录，不能仅依赖进程内计数" → in-memory semaphores are the fast
 *    path for *live* concurrency, and the durable budget/usage ledger (models/ledger) is
 *    the authoritative quota. This module is explicit that it is per-process and says so.
 *  - "同一 API 可以运行多个并发请求，但必须设置最大在途数、队列等待时间、速率限制和公平调度"
 *    → the acquire path has a bounded queue with a timeout that fails with
 *      REGION_CAPACITY_FULL-style backpressure rather than waiting forever.
 *  - "提供方连续失败时熔断；恢复需要半开探测" → `CircuitBreaker` with closed/open/half-open.
 *
 * Fairness note: this is FIFO with a bounded queue. True weighted fairness across tenants is
 * a scheduler concern (§10.6); doing it here would duplicate the scheduler and fight it.
 */

import { ProtocolError } from '@world-harness/protocol';

export interface SemaphoreSnapshot {
  readonly limit: number;
  readonly inFlight: number;
  readonly waiting: number;
}

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
  /** Timer id so a timed-out waiter is removed from the queue, not left to leak. */
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * A bounded counting semaphore with a FIFO queue and per-acquire timeout.
 *
 * Not reentrant: a holder that acquires twice can deadlock itself. Callers hold one permit
 * per provider call, which is the only pattern the gateway uses.
 */
export class Semaphore {
  private inFlight = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    readonly key: string,
    private readonly limit: number,
    private readonly defaultWaitMs = 30_000,
  ) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Semaphore(${key}): limit must be a positive integer, got ${limit}`);
    }
  }

  snapshot(): SemaphoreSnapshot {
    return { limit: this.limit, inFlight: this.inFlight, waiting: this.waiters.length };
  }

  /**
   * Acquire one permit, waiting at most `waitMs` in the queue.
   *
   * Throws `REGION_CAPACITY_FULL` on timeout — the same code the spec uses for "capacity is
   * full, queue or back off" (§42), because from the caller's point of view a saturated
   * provider and a saturated region are the same situation: wait or give up.
   */
  async acquire(waitMs: number = this.defaultWaitMs): Promise<void> {
    if (this.inFlight < this.limit) {
      this.inFlight += 1;
      return;
    }

    if (waitMs <= 0) {
      throw new ProtocolError('REGION_CAPACITY_FULL', `semaphore ${this.key} is saturated`, {
        retryAfterMs: 1000,
        details: { key: this.key, ...this.snapshot() },
      });
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(
          new ProtocolError('REGION_CAPACITY_FULL', `timed out waiting for ${this.key}`, {
            retryAfterMs: 1000,
            details: { key: this.key, waited_ms: waitMs, ...this.snapshot() },
          }),
        );
      }, waitMs);

      this.waiters.push({ resolve, reject, timer });
    });
  }

  /** Release a permit, handing it straight to the next waiter when there is one. */
  release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      clearTimeout(next.timer);
      // The permit transfers directly: inFlight stays the same, so a release+acquire pair
      // cannot let a third caller slip in between.
      next.resolve();
      return;
    }
    if (this.inFlight > 0) this.inFlight -= 1;
  }

  /** Run `fn` holding one permit. */
  async run<T>(fn: () => Promise<T>, waitMs?: number): Promise<T> {
    await this.acquire(waitMs);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

/**
 * Process-wide registry of semaphores.
 *
 * Keys are composed by the caller, e.g. `tenant:abc|provider:deepseek|model:chat|global`.
 * Deliberately unbounded in key count: the number of distinct (tenant, provider, model)
 * tuples is small and bounded by configuration in practice, and evicting a semaphore that
 * still has waiters would break its fairness guarantees.
 */
export class SemaphoreRegistry {
  private readonly semaphores = new Map<string, Semaphore>();

  constructor(
    private readonly defaults: { limit: number; waitMs: number } = { limit: 4, waitMs: 30_000 },
  ) {}

  get(key: string, limit?: number): Semaphore {
    const existing = this.semaphores.get(key);
    if (existing !== undefined) return existing;

    const created = new Semaphore(key, limit ?? this.defaults.limit, this.defaults.waitMs);
    this.semaphores.set(key, created);
    return created;
  }

  /** Snapshot of every live semaphore — used by the health endpoint and tests. */
  snapshot(): readonly SemaphoreSnapshot[] {
    return [...this.semaphores.values()].map((s) => s.snapshot());
  }
}

// ---------------------------------------------------------------------------
// Circuit breaker (§9.4)
// ---------------------------------------------------------------------------

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerOptions {
  /** Consecutive failures that trip the breaker. */
  readonly failureThreshold?: number;
  /** How long the breaker stays open before allowing a probe. */
  readonly openMs?: number;
}

/**
 * A circuit breaker with a single half-open probe.
 *
 * The half-open state admits exactly ONE request. Letting several through would defeat the
 * purpose: if the provider is still down, all of them fail and the "probe" becomes a
 * thundering herd — which is exactly what the breaker exists to prevent.
 */
export class CircuitBreaker {
  private state: BreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private probeInFlight = false;

  private readonly failureThreshold: number;
  private readonly openMs: number;

  constructor(
    readonly key: string,
    options: BreakerOptions = {},
  ) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.openMs = options.openMs ?? 30_000;
  }

  currentState(nowMs: number = Date.now()): BreakerState {
    if (this.state === 'open' && this.openedAt !== null && nowMs - this.openedAt >= this.openMs) {
      // Elapsed: allow a single probe.
      this.state = 'half_open';
      this.probeInFlight = false;
    }
    return this.state;
  }

  /**
   * Refuse the call when the circuit is open, or when another probe is already in flight.
   *
   * Throws `PROVIDER_UNHEALTHY`, which is non-retryable by the caller — retrying into an
   * open breaker is the busy-loop the breaker is protecting against.
   */
  assertMayProceed(nowMs: number = Date.now()): void {
    const state = this.currentState(nowMs);
    if (state === 'open') {
      const remaining =
        this.openedAt === null ? this.openMs : this.openMs - (nowMs - this.openedAt);
      throw new ProtocolError('PROVIDER_UNHEALTHY', `circuit ${this.key} is open`, {
        retryAfterMs: Math.max(1000, Math.ceil(remaining)),
        details: { breaker: this.key, state },
      });
    }
    if (state === 'half_open') {
      if (this.probeInFlight) {
        throw new ProtocolError(
          'PROVIDER_UNHEALTHY',
          `circuit ${this.key} probe already in flight`,
          {
            retryAfterMs: 1000,
            details: { breaker: this.key, state },
          },
        );
      }
      this.probeInFlight = true;
    }
  }

  recordSuccess(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.probeInFlight = false;
  }

  recordFailure(nowMs: number = Date.now()): void {
    this.probeInFlight = false;

    if (this.state === 'half_open') {
      // A failed probe re-opens immediately: the provider has not recovered.
      this.state = 'open';
      this.openedAt = nowMs;
      this.consecutiveFailures = 0;
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAt = nowMs;
      this.consecutiveFailures = 0;
    }
  }

  snapshot(nowMs: number = Date.now()): {
    state: BreakerState;
    failures: number;
    openedAt: number | null;
  } {
    return {
      state: this.currentState(nowMs),
      failures: this.consecutiveFailures,
      openedAt: this.openedAt,
    };
  }
}

/** Registry of breakers, one per provider (per model when a model has separate limits). */
export class BreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  get(key: string, options?: BreakerOptions): CircuitBreaker {
    const existing = this.breakers.get(key);
    if (existing !== undefined) return existing;
    const created = new CircuitBreaker(key, options);
    this.breakers.set(key, created);
    return created;
  }

  snapshot(nowMs: number = Date.now()): Record<string, { state: BreakerState; failures: number }> {
    const out: Record<string, { state: BreakerState; failures: number }> = {};
    for (const [key, breaker] of this.breakers) {
      const snap = breaker.snapshot(nowMs);
      out[key] = { state: snap.state, failures: snap.failures };
    }
    return out;
  }
}

/**
 * Retry with exponential backoff and jitter (§9.4).
 *
 * Jitter is essential: without it, N callers that hit the same rate limit retry in lockstep
 * and hit it again together.
 */
export interface RetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs?: number;
  /** Injectable for tests: no test may sleep on a real timer (§31.2). */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly jitter?: () => number;
}

export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  shouldRetry: (err: unknown) => boolean,
  options: RetryOptions,
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const jitter = options.jitter ?? Math.random;
  const maxDelayMs = options.maxDelayMs ?? 30_000;

  let lastError: unknown;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt === options.maxAttempts || !shouldRetry(err)) throw err;

      const exponential = Math.min(maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      // Full jitter (AWS architecture blog): delay ∈ [0, exponential].
      const delay = Math.floor(jitter() * exponential);
      await sleep(delay);
    }
  }
  throw lastError;
}
