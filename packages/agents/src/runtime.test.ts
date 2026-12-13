/**
 * The agent turn loop (WH-SPEC-001 §8.3–§8.6, §11.2).
 *
 * Every path here runs without a database or a network: a scripted provider plays the model and a
 * recording kit plays the tools. What the tests pin down is the contract the rest of the system
 * leans on — which tools reach the request, how a refusal travels back, and every way a turn can
 * end.
 */

import { describe, expect, it } from 'vitest';

import type {
  GatewayCallOptions,
  GenerateRequest,
  ModelGateway,
  ToolCall,
  ToolSchema,
} from '@world-harness/models';
import { FakeProvider } from '@world-harness/models';

import type { AssembleInput } from './context.js';
import {
  runAgentTurn,
  type RuntimeDeps,
  type StepEvent,
  type ToolKit,
  type ToolRunResult,
} from './runtime.js';

const REGION = {
  region_id: 'region-test',
  display_name: '测试区域',
  notes: '仅用于单元测试',
};

const METRICS_TOOL: ToolSchema = {
  name: 'server.metrics.read.v1',
  description: 'Read server resource metrics',
  parameters: { type: 'object', properties: { node_id: { type: 'string' } } },
};

const READ_METRICS: ToolCall = {
  id: 'call-1',
  name: 'server.metrics.read.v1',
  arguments: { node_id: 'node-1' },
};

function input(overrides: Partial<AssembleInput> = {}): AssembleInput {
  return {
    role: {
      role: 'worker',
      definition_version: 1,
      persona: '测试工人',
      output_requirements: '用中文回答',
    },
    task: {
      task_id: 'task-1',
      title: '测试任务',
      goal: '拿到真实数据并给出结论',
      completion_criteria: ['给出结论'],
      current_step: null,
      attempt_id: 'attempt-1',
    },
    region: REGION,
    tools: [],
    max_sensitivity: 'internal',
    user_message: { kind: 'query', body: '看看负载' },
    ...overrides,
  };
}

class RecordingKit implements ToolKit {
  readonly runs: ToolCall[] = [];

  constructor(
    private readonly tools: readonly ToolSchema[],
    private readonly answer: (call: ToolCall) => ToolRunResult,
  ) {}

  visibleTools(): readonly ToolSchema[] {
    return this.tools;
  }

  async run(call: ToolCall): Promise<ToolRunResult> {
    this.runs.push(call);
    return this.answer(call);
  }
}

const okResult: ToolRunResult = {
  ok: true,
  content: JSON.stringify({ ok: true, nodes: [{ node_id: 'node-1', cpu_percent: 12 }] }),
  operationId: 'op-1',
  capability: 'server.metrics.read.v1',
};

/** A gateway that keeps every request it was asked to serve. */
type RecordingGateway = Pick<ModelGateway, 'call'> & {
  requests: () => readonly GenerateRequest[];
};

function gatewayOf(provider: FakeProvider): RecordingGateway {
  const requests: GenerateRequest[] = [];
  return {
    requests: () => requests,
    call: async (options: GatewayCallOptions) => {
      requests.push(options.request);
      const result = await provider.generate(options.request, new AbortController().signal);
      return { ...result, providerSlug: 'fake', costMinor: null, routeCostRank: 1 };
    },
  };
}

function depsOf(
  provider: FakeProvider,
  kit: ToolKit,
  overrides: Partial<RuntimeDeps> = {},
): RuntimeDeps & { gateway: RecordingGateway } {
  const gateway = gatewayOf(provider);
  const deps: RuntimeDeps = {
    gateway,
    toolkit: kit,
    limits: { maxSteps: 6, maxOutputTokens: 512, stepTimeoutMs: 5_000 },
    model: 'fake-small',
    tracePrefix: 'attempt-1',
    remainingMinor: null,
    ...overrides,
  };
  return { ...deps, gateway };
}

function lastAssistant(messages: readonly { role: string; content: string }[]): string {
  const last = [...messages].reverse().find((message) => message.role === 'assistant');
  return last?.content ?? '';
}

describe('runAgentTurn', () => {
  it('answers directly when the model asks for no tool', async () => {
    const provider = new FakeProvider().script({ kind: 'text', content: '负载正常。' });
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);

    const result = await runAgentTurn(depsOf(provider, kit), input());

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('负载正常。');
    expect(result.steps).toBe(1);
    expect(result.toolCalls).toEqual([]);
    expect(result.error).toBeNull();
    expect(result.truncated).toBe(false);
    expect(kit.runs).toEqual([]);
  });

  it('sends exactly the tools the kit offers, never the ones passed in the input', async () => {
    const provider = new FakeProvider();
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);
    const deps = depsOf(provider, kit);
    const stray: ToolSchema = {
      name: 'stray.tool.v1',
      description: 'not offered',
      parameters: { type: 'object' },
    };

    await runAgentTurn(deps, input({ tools: [stray] }));

    const request = deps.gateway.requests()[0];
    expect(request?.tools).toEqual([METRICS_TOOL]);
    expect(request?.maxOutputTokens).toBe(512);
    expect(request?.timeoutMs).toBe(5_000);
    expect(request?.sensitivity).toBe('internal');
    expect(request?.requestId).toBe('attempt-1:1');
  });

  it('runs a tool call, feeds the result back and finishes on the next answer', async () => {
    const provider = new FakeProvider().script(
      { kind: 'tool_call', calls: [READ_METRICS], content: '我来读取指标。' },
      { kind: 'text', content: 'CPU 12%，负载正常。', inputTokens: 30, outputTokens: 12 },
    );
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);
    const events: StepEvent[] = [];
    const deps = depsOf(provider, kit, {
      onEvent: async (event) => {
        events.push(event);
      },
    });

    const result = await runAgentTurn(deps, input());

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('CPU 12%，负载正常。');
    expect(result.steps).toBe(2);
    expect(result.toolCalls).toEqual([
      {
        step: 1,
        callId: 'call-1',
        name: 'server.metrics.read.v1',
        arguments: { node_id: 'node-1' },
        ok: true,
        operationId: 'op-1',
        capability: 'server.metrics.read.v1',
        errorCode: null,
      },
    ]);
    expect(result.usage.outputTokens).toBeGreaterThan(12);

    const second = deps.gateway.requests()[1];
    expect(second?.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(lastAssistant(second?.messages ?? [])).toBe('我来读取指标。');
    expect(second?.messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call-1' });
    expect(JSON.parse(second?.messages[3]?.content ?? '')).toEqual({
      ok: true,
      nodes: [{ node_id: 'node-1', cpu_percent: 12 }],
    });
    expect(second?.requestId).toBe('attempt-1:2');

    expect(events.map((event) => event.kind)).toEqual([
      'model_started',
      'model_finished',
      'tool_started',
      'tool_finished',
      'model_started',
      'model_finished',
    ]);
  });

  it('feeds a refusal back so the model can correct itself', async () => {
    const refusal: ToolRunResult = {
      ok: false,
      content: JSON.stringify({
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: '先进入区域' },
      }),
      errorCode: 'PERMISSION_DENIED',
      capability: 'server.metrics.read.v1',
    };
    const provider = new FakeProvider().script(
      { kind: 'tool_call', calls: [READ_METRICS] },
      { kind: 'text', content: '没有权限，我先进入区域。' },
    );
    const kit = new RecordingKit([METRICS_TOOL], () => refusal);

    const result = await runAgentTurn(depsOf(provider, kit), input());

    expect(result.status).toBe('completed');
    expect(result.toolCalls[0]).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      operationId: null,
    });
  });

  it('turns a tool that throws into a failed result instead of aborting the turn', async () => {
    const provider = new FakeProvider().script(
      { kind: 'tool_call', calls: [READ_METRICS] },
      { kind: 'text', content: '工具出错了，我如实说明。' },
    );
    const kit: ToolKit = {
      visibleTools: () => [METRICS_TOOL],
      run: async () => {
        throw new Error('adapter exploded');
      },
    };

    const result = await runAgentTurn(depsOf(provider, kit), input());

    expect(result.status).toBe('completed');
    expect(result.toolCalls[0]).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
  });

  it('stops at the step limit when the model keeps asking for tools', async () => {
    const provider = new FakeProvider().script(
      { kind: 'tool_call', calls: [READ_METRICS] },
      { kind: 'tool_call', calls: [{ ...READ_METRICS, id: 'call-2' }] },
      { kind: 'tool_call', calls: [{ ...READ_METRICS, id: 'call-3' }] },
      { kind: 'tool_call', calls: [{ ...READ_METRICS, id: 'call-4' }] },
    );
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);

    const result = await runAgentTurn(
      depsOf(provider, kit, {
        limits: { maxSteps: 3, maxOutputTokens: 512, stepTimeoutMs: 5_000 },
      }),
      input(),
    );

    expect(result.status).toBe('step_limit');
    expect(result.steps).toBe(3);
    expect(result.toolCalls).toHaveLength(3);
    expect(result.finalText).toBe('');
  });

  it('stops before the next model call when asked to', async () => {
    const provider = new FakeProvider().script({ kind: 'tool_call', calls: [READ_METRICS] });
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);
    let checks = 0;
    const deps = depsOf(provider, kit, {
      shouldStop: async () => {
        checks += 1;
        return checks >= 2 ? 'cancel_requested' : null;
      },
    });

    const result = await runAgentTurn(deps, input());

    expect(result.status).toBe('stopped');
    expect(result.stopReason).toBe('cancel_requested');
    expect(result.steps).toBe(1);
    // The model asked for a tool but was stopped before it ran: nothing was executed.
    expect(kit.runs).toEqual([]);
    expect(deps.gateway.requests()).toHaveLength(1);
  });

  it('reports a model failure with its code and stops', async () => {
    const provider = new FakeProvider().script({
      kind: 'error',
      code: 'AUTHENTICATION_FAILED',
      message: 'provider fake rejected the credential',
    });
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);
    const events: StepEvent[] = [];
    const deps = depsOf(provider, kit, {
      onEvent: async (event) => {
        events.push(event);
      },
    });

    const result = await runAgentTurn(deps, input());

    expect(result.status).toBe('failed');
    expect(result.error).toEqual({
      code: 'AUTHENTICATION_FAILED',
      message: 'provider fake rejected the credential',
    });
    expect(result.steps).toBe(1);
    expect(events.at(-1)).toMatchObject({
      kind: 'model_failed',
      errorCode: 'AUTHENTICATION_FAILED',
    });
  });

  it('flags an answer cut off by the output limit', async () => {
    const provider = new FakeProvider().script({
      kind: 'text',
      content: '被截断的答',
      finish: 'length',
    });

    const result = await runAgentTurn(
      depsOf(provider, new RecordingKit([], () => okResult)),
      input(),
    );

    expect(result.status).toBe('completed');
    expect(result.truncated).toBe(true);
  });

  it('omits the tools field when the kit offers nothing', async () => {
    const provider = new FakeProvider();
    const deps = depsOf(provider, new RecordingKit([], () => okResult));

    await runAgentTurn(
      deps,
      input({ notes: '## Regions you may enter\n- 测试区域 (region-test)' }),
    );

    const request = deps.gateway.requests()[0];
    expect(request?.tools).toBeUndefined();
    expect(request?.messages[0]?.content).toContain('## Regions you may enter');
  });

  it('offers a tool the kit adds mid-turn on the very next step, and names the region it entered', async () => {
    const enter: ToolSchema = {
      name: 'enter_region',
      description: 'Enter a region',
      parameters: { type: 'object' },
    };
    const provider = new FakeProvider().script(
      { kind: 'tool_call', calls: [{ id: 'call-1', name: 'enter_region', arguments: {} }] },
      { kind: 'text', content: '已进入区域。' },
    );
    let inside = false;
    const kit: ToolKit = {
      visibleTools: () => (inside ? [METRICS_TOOL] : [enter]),
      run: async () => {
        inside = true;
        return { ok: true, content: '{"ok":true}' };
      },
    };
    const deps = depsOf(provider, kit);
    const { region: _outside, ...conversation } = input();

    const result = await runAgentTurn(deps, () =>
      inside ? { ...conversation, region: REGION } : conversation,
    );

    expect(result.status).toBe('completed');
    const [first, second] = deps.gateway.requests();
    expect(first?.tools).toEqual([enter]);
    expect(first?.messages[0]?.content).not.toContain('## Region');
    // The second call sees the region's tool in both places that describe tools.
    expect(second?.tools).toEqual([METRICS_TOOL]);
    expect(second?.messages[0]?.content).toContain(
      `## Region\n${REGION.display_name} (${REGION.region_id})`,
    );
    // History is carried over, never re-added.
    expect(second?.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
  });

  it('assembles a conversation turn that holds no task and no region', async () => {
    const provider = new FakeProvider().script({ kind: 'text', content: '你好。' });
    const deps = depsOf(provider, new RecordingKit([], () => okResult));
    const { task: _noTask, region: _noRegion, ...conversation } = input();

    await runAgentTurn(deps, conversation);

    const system = deps.gateway.requests()[0]?.messages[0]?.content ?? '';
    expect(system).not.toContain('## Current task');
    expect(system).not.toContain('## Region');
    expect(system).toContain('## Output requirements');
  });
});

/**
 * The budget a turn spends against (§9.6, §9.3).
 *
 * A ceiling fixed when the turn started would let a long turn spend past it, because another
 * worker, or this turn's own earlier steps, may have drawn the persisted amount down meanwhile.
 * So the loop asks again before every call, and what it asks is the only number the gateway sees.
 */
describe('runAgentTurn budget', () => {
  /** A gateway that records the budget of every call instead of trusting the provider's. */
  function budgetGateway(provider: FakeProvider): {
    gateway: Pick<ModelGateway, 'call'>;
    budgets: (number | null)[];
  } {
    const budgets: (number | null)[] = [];
    return {
      budgets,
      gateway: {
        call: async (options: GatewayCallOptions) => {
          budgets.push(options.budget.remainingMinor);
          const result = await provider.generate(options.request, new AbortController().signal);
          return { ...result, providerSlug: 'fake', costMinor: null, routeCostRank: 1 };
        },
      },
    };
  }

  it('re-reads the remaining budget before every model call', async () => {
    const provider = new FakeProvider().script(
      { kind: 'tool_call', calls: [READ_METRICS], content: '读取。' },
      { kind: 'text', content: '负载正常。' },
    );
    const kit = new RecordingKit([METRICS_TOOL], () => okResult);
    const { gateway, budgets } = budgetGateway(provider);
    // A store whose answer changes between the two steps, as a concurrent worker would make it.
    const answers = [500, 120];
    let asked = 0;

    const result = await runAgentTurn(
      {
        gateway,
        toolkit: kit,
        limits: { maxSteps: 6, maxOutputTokens: 512, stepTimeoutMs: 5_000 },
        model: 'fake-small',
        tracePrefix: 'attempt-1',
        remainingMinor: 999,
        remainingBudget: async () => answers[asked++] ?? null,
      },
      input(),
    );

    expect(result.status).toBe('completed');
    expect(result.steps).toBe(2);
    expect(asked).toBe(2);
    // The stale value from the start of the turn is never the one the gateway is given.
    expect(budgets).toEqual([500, 120]);
  });

  it('falls back to the ceiling the turn started with when no live reading is offered', async () => {
    const provider = new FakeProvider().script({ kind: 'text', content: '负载正常。' });
    const { gateway, budgets } = budgetGateway(provider);

    await runAgentTurn(
      {
        gateway,
        toolkit: new RecordingKit([], () => okResult),
        limits: { maxSteps: 6, maxOutputTokens: 512, stepTimeoutMs: 5_000 },
        model: 'fake-small',
        tracePrefix: 'attempt-1',
        remainingMinor: 42,
      },
      input(),
    );

    expect(budgets).toEqual([42]);
  });

  it('sends an unlimited budget as null, not as zero', async () => {
    const provider = new FakeProvider().script({ kind: 'text', content: '负载正常。' });
    const { gateway, budgets } = budgetGateway(provider);

    await runAgentTurn(
      {
        gateway,
        toolkit: new RecordingKit([], () => okResult),
        limits: { maxSteps: 6, maxOutputTokens: 512, stepTimeoutMs: 5_000 },
        model: 'fake-small',
        tracePrefix: 'attempt-1',
        remainingMinor: null,
        remainingBudget: async () => null,
      },
      input(),
    );

    expect(budgets).toEqual([null]);
  });
});
