import { describe, expect, it } from 'vitest';

import {
  ERROR_CODES,
  ProtocolError,
  denied,
  isRetryable,
  pickCorrelation,
  retryPolicyFor,
  toErrorEnvelope,
} from './errors.js';
import {
  aggregateKeyOf,
  looksLikeEventType,
  maxSensitivity,
  type EventEnvelope,
} from './events.js';

describe('retry policy table (§42)', () => {
  it('covers every error code', () => {
    for (const code of ERROR_CODES) {
      expect(retryPolicyFor(code)).toBeDefined();
    }
  });

  it('never retries a permission denial', () => {
    expect(isRetryable('PERMISSION_DENIED')).toBe(false);
    expect(retryPolicyFor('PERMISSION_DENIED')).toEqual({ kind: 'no_retry' });
  });

  it('reconciles before retrying an unknown external result (T-02)', () => {
    expect(retryPolicyFor('RESULT_UNKNOWN')).toEqual({ kind: 'reconcile_first' });
  });

  it('queues capacity and lease conflicts instead of failing (§42: 是，排队)', () => {
    expect(retryPolicyFor('REGION_CAPACITY_FULL')).toEqual({ kind: 'queue' });
    expect(retryPolicyFor('TOOL_LEASE_CONFLICT')).toEqual({ kind: 'queue' });
    // "是，排队" still means the request will be attempted again, so the flag is true;
    // the queue position travels in details/retry_after_ms.
    expect(isRetryable('REGION_CAPACITY_FULL')).toBe(true);
    expect(isRetryable('TOOL_LEASE_CONFLICT')).toBe(true);
  });

  it('does not report a reconcile-first outcome as retryable (§42: 不直接重试)', () => {
    expect(isRetryable('RESULT_UNKNOWN')).toBe(false);
    expect(isRetryable('EXECUTION_TIMEOUT')).toBe(false);
  });

  it('backs off with a finite attempt cap', () => {
    const policy = retryPolicyFor('MODEL_RATE_LIMITED');
    expect(policy.kind).toBe('retry');
    if (policy.kind === 'retry') {
      expect(policy.maxAttempts).toBeGreaterThan(0);
      expect(policy.baseDelayMs).toBeGreaterThan(0);
    }
  });
});

describe('ProtocolError envelope (§6.5)', () => {
  it('serialises to the standard shape', () => {
    const err = new ProtocolError('TOOL_LEASE_CONFLICT', '目标工具当前由另一任务独占', {
      retryAfterMs: 5000,
      traceId: 'trace-1',
      details: { resource_key: 'node:1:service:api' },
    });
    expect(err.toEnvelope()).toEqual({
      error: {
        code: 'TOOL_LEASE_CONFLICT',
        message: '目标工具当前由另一任务独占',
        retryable: true,
        retry_after_ms: 5000,
        details: { resource_key: 'node:1:service:api' },
        trace_id: 'trace-1',
        safe_to_expose: true,
      },
    });
  });

  it('omits optional fields rather than emitting undefined', () => {
    const payload = new ProtocolError('INTERNAL', 'boom').toPayload();
    expect(Object.keys(payload).sort()).toEqual(
      ['code', 'message', 'retryable', 'safe_to_expose'].sort(),
    );
  });

  it('keeps the cause chain', () => {
    const root = new Error('socket hangup');
    const err = new ProtocolError('EXECUTION_TIMEOUT', 'timeout', { cause: root });
    expect(err.cause).toBe(root);
  });

  it('denied() is always the same non-retryable denial', () => {
    const err = denied('not allowed here');
    expect(err.code).toBe('PERMISSION_DENIED');
    expect(err.retryable).toBe(false);
  });
});

describe('toErrorEnvelope', () => {
  it('passes ProtocolError through', () => {
    expect(toErrorEnvelope(new ProtocolError('NODE_OFFLINE', 'x')).error.code).toBe('NODE_OFFLINE');
  });

  it('wraps unknown throws as non-exposable INTERNAL', () => {
    const envelope = toErrorEnvelope(new Error('db password is hunter2'), 'trace-9');
    expect(envelope.error.code).toBe('INTERNAL');
    expect(envelope.error.retryable).toBe(false);
    expect(envelope.error.safe_to_expose).toBe(false);
    expect(envelope.error.trace_id).toBe('trace-9');
  });

  it('wraps non-Error throws', () => {
    expect(toErrorEnvelope('string thrown').error.message).toBe('string thrown');
  });
});

describe('pickCorrelation', () => {
  it('drops undefined fields', () => {
    const ids = pickCorrelation({ trace_id: 'a', task_id: undefined, request_id: 'r' });
    expect(ids).toEqual({ trace_id: 'a', request_id: 'r' });
  });
});

describe('event helpers', () => {
  it('maps an event to its aggregate key', () => {
    const event = { subject: { kind: 'task', id: 't-1' } } as Pick<EventEnvelope, 'subject'>;
    expect(aggregateKeyOf(event)).toEqual({ aggregate_type: 'task', aggregate_id: 't-1' });
  });

  it('distinguishes event types from commands', () => {
    expect(looksLikeEventType('tool.finished')).toBe(true);
    expect(looksLikeEventType('region.entered')).toBe(true);
    expect(looksLikeEventType('EnterRegion')).toBe(false);
    expect(looksLikeEventType('region.enter_requested')).toBe(true);
    expect(looksLikeEventType('tool.request')).toBe(false);
  });

  it('computes the stricter sensitivity', () => {
    expect(maxSensitivity('internal', 'private')).toBe('private');
    expect(maxSensitivity('secret', 'public')).toBe('secret');
    expect(maxSensitivity('public', 'public')).toBe('public');
  });
});
