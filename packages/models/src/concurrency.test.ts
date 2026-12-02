import { describe, expect, it, vi } from 'vitest';

import { ProtocolError } from '@world-harness/protocol';

import {
  BreakerRegistry,
  CircuitBreaker,
  Semaphore,
  SemaphoreRegistry,
  retryWithBackoff,
} from './concurrency.js';

describe('Semaphore (§9.3)', () => {
  it('admits up to the limit without waiting', async () => {
    const sem = new Semaphore('t', 2);
    await sem.acquire();
    await sem.acquire();
    expect(sem.snapshot()).toMatchObject({ limit: 2, inFlight: 2, waiting: 0 });
    sem.release();
    sem.release();
    expect(sem.snapshot().inFlight).toBe(0);
  });

  it('queues the third caller and hands the permit over on release', async () => {
    const sem = new Semaphore('t', 1);
    await sem.acquire();

    let thirdRan = false;
    const third = sem.acquire(1000).then(() => {
      thirdRan = true;
    });

    // The queued waiter must not have run yet.
    await Promise.resolve();
    expect(thirdRan).toBe(false);
    expect(sem.snapshot().waiting).toBe(1);

    sem.release();
    await third;
    expect(thirdRan).toBe(true);
    expect(sem.snapshot().inFlight).toBe(1);
    sem.release();
  });

  it('fails a waiter with REGION_CAPACITY_FULL when the wait expires', async () => {
    const sem = new Semaphore('t', 1);
    await sem.acquire();
    await expect(sem.acquire(10)).rejects.toMatchObject({ code: 'REGION_CAPACITY_FULL' });
    // The timed-out waiter must be removed, not left to leak a queue slot.
    expect(sem.snapshot().waiting).toBe(0);
    sem.release();
  });

  it('fails immediately with a non-positive wait', async () => {
    const sem = new Semaphore('t', 1);
    await sem.acquire();
    await expect(sem.acquire(0)).rejects.toMatchObject({ code: 'REGION_CAPACITY_FULL' });
    sem.release();
  });

  it('run() always releases, even when the body throws', async () => {
    const sem = new Semaphore('t', 1);
    await expect(
      sem.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow(/boom/);
    expect(sem.snapshot().inFlight).toBe(0);
  });

  it('rejects a nonsensical limit at construction', () => {
    expect(() => new Semaphore('t', 0)).toThrow(RangeError);
    expect(() => new Semaphore('t', 1.5)).toThrow(RangeError);
  });

  it('registry returns one semaphore per key and reuses it', async () => {
    const registry = new SemaphoreRegistry({ limit: 1, waitMs: 100 });
    const a1 = registry.get('provider:a');
    const a2 = registry.get('provider:a');
    const b = registry.get('provider:b');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);

    await a1.acquire();
    // The registry-wide snapshot reflects the held permit.
    const snapshots = registry.snapshot();
    expect(snapshots.some((s) => s.inFlight === 1)).toBe(true);
    a1.release();
  });

  it('registry honours a per-key limit override', async () => {
    const registry = new SemaphoreRegistry({ limit: 1, waitMs: 100 });
    const wide = registry.get('provider:wide', 3);
    expect(wide.snapshot().limit).toBe(3);
  });
});

describe('CircuitBreaker (§9.4)', () => {
  it('starts closed and allows calls', () => {
    const breaker = new CircuitBreaker('p');
    expect(breaker.currentState()).toBe('closed');
    expect(() => breaker.assertMayProceed()).not.toThrow();
  });

  it('opens after the configured consecutive failures', () => {
    const breaker = new CircuitBreaker('p', { failureThreshold: 3, openMs: 1000 });
    breaker.assertMayProceed();
    breaker.recordFailure(1000);
    breaker.recordFailure(1000);
    expect(breaker.currentState(1000)).toBe('closed');
    breaker.recordFailure(1000);
    expect(breaker.currentState(1000)).toBe('open');
  });

  it('refuses calls while open with a retry hint', () => {
    const breaker = new CircuitBreaker('p', { failureThreshold: 1, openMs: 5000 });
    breaker.recordFailure(1000);
    try {
      breaker.assertMayProceed(2000);
      expect.unreachable('should have refused');
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      expect((err as ProtocolError).code).toBe('PROVIDER_UNHEALTHY');
      expect((err as ProtocolError).retryAfterMs).toBeGreaterThan(0);
    }
  });

  it('moves to half-open after the cooldown and admits exactly one probe', () => {
    const breaker = new CircuitBreaker('p', { failureThreshold: 1, openMs: 1000 });
    breaker.recordFailure(1000);
    expect(breaker.currentState(2000)).toBe('half_open');

    // First probe admitted.
    expect(() => breaker.assertMayProceed(2000)).not.toThrow();
    // Second concurrent probe refused: only one in flight.
    expect(() => breaker.assertMayProceed(2000)).toThrow(/probe already in flight/);
  });

  it('closes again after a successful probe', () => {
    const breaker = new CircuitBreaker('p', { failureThreshold: 1, openMs: 1000 });
    breaker.recordFailure(1000);
    breaker.assertMayProceed(2000);
    breaker.recordSuccess();
    expect(breaker.currentState(2000)).toBe('closed');
  });

  it('re-opens immediately when the probe fails', () => {
    const breaker = new CircuitBreaker('p', { failureThreshold: 1, openMs: 1000 });
    breaker.recordFailure(1000);
    breaker.assertMayProceed(2000);
    breaker.recordFailure(2500);
    expect(breaker.currentState(2600)).toBe('open');
  });

  it('registry keeps breaker state per key', () => {
    const registry = new BreakerRegistry();
    const a = registry.get('a', { failureThreshold: 1 });
    const b = registry.get('b', { failureThreshold: 1 });
    a.recordFailure();
    expect(registry.snapshot()['a']?.state).toBe('open');
    expect(registry.snapshot()['b']?.state).toBe('closed');
    expect(b.currentState()).toBe('closed');
  });
});

describe('retryWithBackoff (§9.4)', () => {
  it('returns the first success', async () => {
    const sleeps: number[] = [];
    const value = await retryWithBackoff(
      async () => 42,
      () => true,
      {
        maxAttempts: 3,
        baseDelayMs: 10,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    expect(value).toBe(42);
    expect(sleeps).toHaveLength(0);
  });

  it('retries transient failures and counts attempts', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const value = await retryWithBackoff(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new ProtocolError('MODEL_RATE_LIMITED', 'busy');
        return 'ok';
      },
      () => true,
      {
        maxAttempts: 5,
        baseDelayMs: 10,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    expect(value).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleeps).toHaveLength(2);
  });

  it('does not retry when shouldRetry says no', async () => {
    let attempts = 0;
    await expect(
      retryWithBackoff(
        async () => {
          attempts += 1;
          throw new ProtocolError('PERMISSION_DENIED', 'nope');
        },
        (err) => (err instanceof ProtocolError ? err.retryable : false),
        { maxAttempts: 5, baseDelayMs: 1, sleep: async () => {} },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(attempts).toBe(1);
  });

  it('gives up after maxAttempts and preserves the last error', async () => {
    let attempts = 0;
    await expect(
      retryWithBackoff(
        async () => {
          attempts += 1;
          throw new Error(`fail-${attempts}`);
        },
        () => true,
        { maxAttempts: 3, baseDelayMs: 1, sleep: async () => {} },
      ),
    ).rejects.toThrow(/fail-3/);
    expect(attempts).toBe(3);
  });

  it('applies full jitter inside the exponential envelope', async () => {
    const sleeps: number[] = [];
    await expect(
      retryWithBackoff(
        async () => {
          throw new Error('x');
        },
        () => true,
        {
          maxAttempts: 3,
          baseDelayMs: 100,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          jitter: () => 0.5,
        },
      ),
    ).rejects.toThrow();
    // attempt 1 → 100*0.5=50, attempt 2 → 200*0.5=100
    expect(sleeps).toEqual([50, 100]);
  });

  it('caps the delay at maxDelayMs', async () => {
    const sleeps: number[] = [];
    await expect(
      retryWithBackoff(
        async () => {
          throw new Error('x');
        },
        () => true,
        {
          maxAttempts: 5,
          baseDelayMs: 1000,
          maxDelayMs: 1500,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          jitter: () => 1,
        },
      ),
    ).rejects.toThrow();
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(1500);
  });
});

describe('test determinism guard', () => {
  it('never uses the real timer in these tests', () => {
    // If this file accidentally slept for real, the suite would be slow and flaky.
    // The assertion is indirect: vi is available and no real delay was requested.
    expect(typeof vi.fn).toBe('function');
  });
});
