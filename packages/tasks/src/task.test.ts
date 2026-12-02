import { describe, expect, it } from 'vitest';

import {
  assertAcyclic,
  assertTaskTransition,
  canTransitionTask,
  canonicalStringify,
  isTerminal,
  judgeIdempotency,
  normalizeInputHash,
  topologicalOrder,
  validateTaskSpec,
  type TaskSpec,
} from './task.js';

function spec(overrides: Partial<TaskSpec> = {}): TaskSpec {
  return {
    task_spec_version: 1,
    task_id: 'task-1',
    tenant_id: 't-1',
    title: 'Read server metrics',
    goal: 'Produce a read-only diagnostic',
    created_by: 'user-1',
    allowed_regions: ['region:server'],
    allowed_capabilities: ['server.metrics.read.v1'],
    completion_criteria: ['Report cites real metric values'],
    ...overrides,
  };
}

describe('task state machine (§12.2)', () => {
  it('walks the documented happy path', () => {
    expect(canTransitionTask('proposed', 'queued')).toBe(true);
    expect(canTransitionTask('queued', 'dispatching')).toBe(true);
    expect(canTransitionTask('dispatching', 'running')).toBe(true);
    expect(canTransitionTask('running', 'verifying')).toBe(true);
    expect(canTransitionTask('verifying', 'succeeded')).toBe(true);
  });

  it('refuses to jump from queued to succeeded', () => {
    expect(canTransitionTask('queued', 'succeeded')).toBe(false);
    expect(() => assertTaskTransition('queued', 'succeeded')).toThrow(/illegal task transition/);
  });

  it('treats every success/failure outcome as terminal', () => {
    for (const status of ['succeeded', 'failed', 'cancelled', 'partially_succeeded'] as const) {
      expect(isTerminal(status)).toBe(true);
      expect(canTransitionTask(status, 'running')).toBe(false);
    }
  });

  it('does not let a terminal attempt be rewritten by a late step (§30.6)', () => {
    expect(canTransitionTask('succeeded', 'failed')).toBe(false);
    expect(canTransitionTask('partially_succeeded', 'succeeded')).toBe(false);
  });

  it('allows result_unknown to resolve only into an outcome', () => {
    expect(canTransitionTask('result_unknown', 'succeeded')).toBe(true);
    expect(canTransitionTask('result_unknown', 'failed')).toBe(true);
    expect(canTransitionTask('result_unknown', 'running')).toBe(false);
  });

  it('supports cancellation from every in-flight state', () => {
    for (const status of ['queued', 'dispatching', 'running', 'waiting_tool'] as const) {
      expect(canTransitionTask(status, 'cancel_requested')).toBe(true);
    }
    expect(canTransitionTask('cancel_requested', 'cancelled')).toBe(true);
  });

  it('routes a retry through retry_wait rather than straight back to running', () => {
    expect(canTransitionTask('running', 'retry_wait')).toBe(true);
    expect(canTransitionTask('retry_wait', 'queued')).toBe(true);
    expect(canTransitionTask('retry_wait', 'running')).toBe(false);
  });
});

describe('TaskSpec validation (§12.1)', () => {
  it('accepts the documented shape', () => {
    expect(() => validateTaskSpec(spec())).not.toThrow();
  });

  it('requires at least one completion criterion (§4.4)', () => {
    expect(() => validateTaskSpec(spec({ completion_criteria: [] }))).toThrow(
      /completion criterion/,
    );
  });

  it('rejects a blank goal or title', () => {
    expect(() => validateTaskSpec(spec({ goal: '  ' }))).toThrow(/goal/);
    expect(() => validateTaskSpec(spec({ title: '' }))).toThrow(/title/);
  });

  it('rejects an unsupported spec version', () => {
    expect(() => validateTaskSpec(spec({ task_spec_version: 2 as never }))).toThrow(
      /unsupported task_spec_version/,
    );
  });

  it('requires dotted capability names', () => {
    expect(() => validateTaskSpec(spec({ allowed_capabilities: ['restart'] }))).toThrow(/dotted/);
  });

  it('rejects a negative budget', () => {
    expect(() => validateTaskSpec(spec({ budget: { max_model_cost: -5 } }))).toThrow(/budget/);
    expect(() => validateTaskSpec(spec({ budget: { max_steps: 0 } }))).toThrow(/max_steps/);
  });

  it('accepts an empty allowed list (which means nothing is allowed)', () => {
    // Explicitly documented behaviour: empty != everything.
    expect(() =>
      validateTaskSpec(spec({ allowed_capabilities: [], allowed_regions: [] })),
    ).not.toThrow();
  });
});

describe('idempotency (§12.5)', () => {
  it('produces the same hash regardless of key order', () => {
    expect(normalizeInputHash({ a: 1, b: 2 })).toBe(normalizeInputHash({ b: 2, a: 1 }));
  });

  it('produces different hashes for different input', () => {
    expect(normalizeInputHash({ amount: 50 })).not.toBe(normalizeInputHash({ amount: 60 }));
  });

  it('ignores undefined fields so an omitted optional key does not look different', () => {
    expect(normalizeInputHash({ a: 1, b: undefined })).toBe(normalizeInputHash({ a: 1 }));
  });

  it('treats a first occurrence as new', () => {
    expect(judgeIdempotency(null, { inputHash: 'h1' })).toEqual({ outcome: 'new' });
  });

  it('replays the original for the same key and input', () => {
    expect(judgeIdempotency({ inputHash: 'h1', status: 'succeeded' }, { inputHash: 'h1' })).toEqual(
      {
        outcome: 'replay',
      },
    );
  });

  it('reports a conflict for the same key with different input', () => {
    expect(
      judgeIdempotency({ inputHash: 'h1', status: 'succeeded' }, { inputHash: 'h2' }),
    ).toMatchObject({ outcome: 'conflict' });
  });

  it('canonicalises nested structures deterministically', () => {
    expect(canonicalStringify({ x: [1, { b: 2, a: 1 }] })).toBe('{"x":[1,{"a":1,"b":2}]}');
  });
});

describe('dependency graph (§12.4)', () => {
  it('accepts an acyclic graph', () => {
    expect(() =>
      assertAcyclic(
        ['a', 'b', 'c'],
        [
          { taskId: 'b', dependsOn: 'a' },
          { taskId: 'c', dependsOn: 'b' },
        ],
      ),
    ).not.toThrow();
  });

  it('rejects a self dependency', () => {
    expect(() => assertAcyclic(['a'], [{ taskId: 'a', dependsOn: 'a' }])).toThrow(
      /depends on itself/,
    );
  });

  it('rejects a cycle and names the path', () => {
    try {
      assertAcyclic(
        ['a', 'b', 'c'],
        [
          { taskId: 'a', dependsOn: 'b' },
          { taskId: 'b', dependsOn: 'c' },
          { taskId: 'c', dependsOn: 'a' },
        ],
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as Error).message).toMatch(/cycle/);
      expect((err as { details?: { cycle?: string[] } }).details?.cycle).toBeDefined();
    }
  });

  it('rejects a dependency on an unknown task', () => {
    expect(() => assertAcyclic(['a'], [{ taskId: 'a', dependsOn: 'ghost' }])).toThrow(
      /unknown task/,
    );
  });

  it('orders dependencies before dependents', () => {
    const order = topologicalOrder(
      ['c', 'b', 'a'],
      [
        { taskId: 'c', dependsOn: 'b' },
        { taskId: 'b', dependsOn: 'a' },
      ],
    );
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('is deterministic for independent tasks', () => {
    const nodes = ['a', 'b', 'c'];
    expect(topologicalOrder(nodes, [])).toEqual(['a', 'b', 'c']);
  });
});
