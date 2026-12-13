/**
 * Turn orchestration without a database or a network (WH-SPEC-001 §8.3, §8.5, §12.3, §13).
 *
 * A fake store stands in for PostgreSQL and a scripted provider for the model. What the tests
 * pin down is every way a turn can end and what the runtime does about it: that a task is never
 * left running with nobody running it, that a verification nobody could perform is not a pass,
 * and that the first closed loop — enter a region, call a capability, answer, be checked —
 * produces exactly the records it should.
 */

import { describe, expect, it } from 'vitest';

import type { GatewayCallOptions, GenerateRequest } from '@world-harness/models';
import { FakeProvider } from '@world-harness/models';
import type { AgentStatus, StopReason } from '@world-harness/agents';
import { BUILTIN_CAPABILITIES, type GatewayPorts } from '@world-harness/capabilities';
import { ProtocolError } from '@world-harness/protocol';
import type { OperationEvidenceRow } from '@world-harness/kernel';
import type { PresenceSession } from '@world-harness/regions';
import {
  assessVerification,
  assertIndependent,
  type Evidence,
  type EvidenceGrade,
} from '@world-harness/verification';

import type { CapabilityExecutorEntry } from './toolkit.js';
import { runConversationTurn, runTaskTurn, type TurnDeps } from './turn.js';
import type {
  ClaimedMessage,
  ClaimedTask,
  ConversationContext,
  ModelCallRecord,
  ModelRoute,
  TaskContext,
  ToolkitActions,
  TurnScope,
  TurnStore,
} from './types.js';

const METRICS = BUILTIN_CAPABILITIES.find(
  (capability) => capability.name === 'server.metrics.read.v1',
)!;

const REGION = { id: 'region-prod', display_name: '服务机房', state: 'active' };
const MESSAGE: ClaimedMessage = {
  tenantId: 'tenant-1',
  agentInstanceId: 'agent-1',
  id: 'message-1',
  kind: 'suggestion',
  body: '看看服务器现在负载怎么样',
};
const TASK: ClaimedTask = {
  tenantId: 'tenant-1',
  agentInstanceId: 'agent-1',
  taskId: 'task-1',
  attemptId: 'attempt-1',
};

class FakeStore implements TurnStore {
  readonly statuses: AgentStatus[] = [];
  readonly steps: string[] = [];
  readonly modelCalls: ModelCallRecord[] = [];
  readonly posted: { text: string; taskId: string | null }[] = [];
  readonly createdTasks: { title: string; regionId: string; capabilities: string[] }[] = [];
  readonly entered: string[] = [];
  readonly left: string[] = [];
  readonly admissions: string[] = [];
  readonly unclaimed: string[] = [];
  /** Lifecycle calls in order, so a test can assert on the sequence, not just the end. */
  readonly events: string[] = [];
  readonly parked: { detail: string; cancel: boolean }[] = [];
  settled = 0;
  stopReason: StopReason | null = null;
  loadConversationError: unknown = null;
  conversation: ConversationContext = {
    role: { role: 'worker', definition_version: 1 },
    history: [],
    route: {
      gateway: {
        call: async () => {
          throw new Error('route not set');
        },
      },
      model: '',
      providerSlug: 'fake',
      maxSensitivity: 'internal',
      maxContextTokens: null,
      maxOutputTokens: null,
    },
    regions: [REGION],
    capabilities: [{ name: METRICS.name, description: METRICS.description }],
    /** Set by a test to prove the memories reach the prompt. */
    memories: [],
  };
  taskContext: TaskContext = {
    role: { role: 'worker', definition_version: 1 },
    task: {
      title: '报告服务器负载',
      goal: '读取服务器的负载并报告',
      completion_criteria: ['负载已读取并在回答中报告'],
      allowed_capabilities: [METRICS.name],
    },
    history: [],
    route: {
      gateway: {
        call: async () => {
          throw new Error('route not set');
        },
      },
      model: '',
      providerSlug: 'fake',
      maxSensitivity: 'internal',
      maxContextTokens: null,
      maxOutputTokens: null,
    },
    regions: [REGION],
    /** Set by a test to prove the memories reach the prompt. */
    memories: [],
  };
  operations: readonly OperationEvidenceRow[] = [];
  verification: { conclusion: string; failureReason: string | null } | null = null;
  verificationChecks: readonly { name: string; passed: boolean }[] = [];

  async claimConversation(): Promise<ClaimedMessage | null> {
    return null;
  }
  async claimTask(): Promise<ClaimedTask | null> {
    return null;
  }
  async loadConversation(): Promise<ConversationContext> {
    if (this.loadConversationError !== null) throw this.loadConversationError;
    return this.conversation;
  }
  async loadTask(): Promise<TaskContext> {
    return this.taskContext;
  }
  async shouldStop(): Promise<StopReason | null> {
    return this.stopReason;
  }
  /** What `remainingBudget` answers; a test can move it between steps to prove it is re-read. */
  budget: number | null = null;
  budgetAsks = 0;
  async remainingBudget(): Promise<number | null> {
    this.budgetAsks += 1;
    return this.budget;
  }
  async setAgentStatus(_scope: TurnScope, to: AgentStatus): Promise<boolean> {
    this.statuses.push(to);
    return true;
  }
  async recordStep(_scope: TurnScope, step: string): Promise<void> {
    this.steps.push(step);
  }
  async recordModelCall(record: ModelCallRecord): Promise<void> {
    this.modelCalls.push(record);
  }
  async postAssistant(input: { scope: TurnScope; text: string }): Promise<void> {
    this.posted.push({ text: input.text, taskId: input.scope.taskId });
  }
  async settleAgent(): Promise<void> {
    this.settled += 1;
  }
  async unclaimMessage(messageId: string): Promise<void> {
    this.unclaimed.push(messageId);
  }
  async admitQueued(tenantId: string): Promise<void> {
    this.admissions.push(tenantId);
  }
  toolkitActions(): ToolkitActions {
    return {
      enterRegion: async ({ regionId }) => {
        this.entered.push(regionId);
        const session: PresenceSession = {
          id: `session-${this.entered.length}`,
          regionId,
          taskId: TASK.taskId,
          agentInstanceId: TASK.agentInstanceId,
          purpose: 'worker',
          allowedCapabilities: [METRICS.name],
          dataScope: {},
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          policyVersion: 1,
        };
        return { session, region: REGION };
      },
      leaveRegion: async (sessionId) => {
        this.left.push(sessionId);
      },
      createTask: async (input) => {
        this.createdTasks.push({
          title: input.title,
          regionId: input.regionId,
          capabilities: [...input.capabilities],
        });
        return { taskId: 'task-new', status: 'queued' };
      },
      listTasks: async () => [],
    };
  }
  async beginVerification(): Promise<void> {
    this.events.push('begin_verification');
  }
  async operationsOf(): Promise<readonly OperationEvidenceRow[]> {
    return this.operations;
  }
  async recordVerification(input: {
    executorPrincipal: string;
    requiredGrade: EvidenceGrade;
    evidence: readonly Evidence[];
    checks: readonly { name: string; passed: boolean }[];
  }) {
    // The same independence rule the real store applies: the agent that did the work is not
    // the verifier.
    assertIndependent(input.executorPrincipal, 'verifier:centre');
    // The real rules decide, so a "passed" here means what it means in production.
    const outcome = assessVerification({
      taskId: TASK.taskId,
      attemptId: TASK.attemptId,
      requiredGrade: input.requiredGrade,
      evidence: [...input.evidence],
      checks: [...input.checks] as never,
    });
    this.verification = {
      conclusion: outcome.conclusion,
      failureReason:
        outcome.conclusion === 'failed' || outcome.conclusion === 'inconclusive'
          ? outcome.reasons.join('; ')
          : null,
    };
    this.verificationChecks = input.checks.map((check) => ({
      name: check.name,
      passed: check.passed,
    }));
    return {
      verificationId: 'verification-1',
      ...this.verification,
      conclusion: outcome.conclusion,
    };
  }
  async finishTask(input: { status: 'succeeded' | 'failed'; verdict: string }): Promise<void> {
    this.events.push(`finish:${input.status}:${input.verdict}`);
  }
  async parkTask(input: { detail: string; cancel: boolean }): Promise<void> {
    this.events.push(`park:${input.cancel ? 'cancel' : 'block'}`);
    this.parked.push(input);
  }
  async reconcile(): Promise<{ parked_tasks: number; released_agents: number }> {
    return { parked_tasks: 0, released_agents: 0 };
  }
}

/** A gateway that records every request and lets a test abort the turn mid-call. */
function gatewayOf(
  provider: FakeProvider,
  options: { abortOnCall?: number; controller?: AbortController } = {},
): { gateway: ModelRoute['gateway']; requests: () => readonly GenerateRequest[] } {
  const requests: GenerateRequest[] = [];
  let calls = 0;
  return {
    requests: () => requests,
    gateway: {
      call: async (call: GatewayCallOptions) => {
        calls += 1;
        requests.push(call.request);
        if (options.abortOnCall === calls) {
          options.controller?.abort();
          throw new ProtocolError('EXECUTION_TIMEOUT', 'request cancelled by the caller');
        }
        const result = await provider.generate(
          call.request,
          call.signal ?? new AbortController().signal,
        );
        return { ...result, providerSlug: 'fake', costMinor: null, routeCostRank: 1 };
      },
    },
  };
}

/** Ports that let every call through, so a test is about the turn and not about the gateway. */
function passThroughPorts(): GatewayPorts {
  return {
    leases: {
      acquire: async (input) => ({
        leaseId: 'lease-1',
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        mode: input.mode,
        resourceKey: 'capability:test',
      }),
      release: async () => {},
      assertFencing: async () => {},
    },
    validateArgs: () => [],
    authorizeTaskCapability: async () => {},
    checkPresence: async () => {},
    checkApproval: async () => {},
    findOperation: async () => null,
    createOperation: async () => 'op-1',
    recordProviderOperationId: async () => {},
    settleOperation: async () => {},
    assertProviderHealthy: async () => {},
    hashArgs: () => 'hash',
  };
}

function executorOf(output: unknown, invoked: { count: number }): CapabilityExecutorEntry {
  return {
    definition: METRICS,
    parameters: { type: 'object', properties: {} },
    capabilityId: 'cap-1',
    invoke: async (_call: unknown) => {
      invoked.count += 1;
      return { kind: 'succeeded', output };
    },
  };
}

function harness(options: { judge?: boolean; signal?: AbortSignal } = {}) {
  const store = new FakeStore();
  const provider = new FakeProvider();
  const recording = gatewayOf(provider);
  const route: ModelRoute = {
    gateway: recording.gateway,
    model: 'fake-small',
    providerSlug: 'fake',
    maxSensitivity: 'internal',
    // Unknown window: the prompt budget keeps its documented default, which is what a fake
    // provider that declares nothing should behave like.
    maxContextTokens: null,
    maxOutputTokens: null,
  };
  store.conversation = { ...store.conversation, route };
  store.taskContext = { ...store.taskContext, route };
  const invoked = { count: 0 };
  const executor = executorOf({ nodes: [{ node_id: 'node-1', cpu_percent: 12 }] }, invoked);
  const deps: TurnDeps = {
    store,
    ports: passThroughPorts(),
    executors: async () => new Map([[METRICS.name, executor]]),
    limits: { maxSteps: 6, maxOutputTokens: 512, stepTimeoutMs: 5_000 },
    judge: options.judge ?? false,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  return { store, provider, recording, invoked, deps };
}

const toolMessage = (request: GenerateRequest | undefined, index: number): string => {
  const message = request?.messages.filter((item) => item.role === 'tool')[index];
  return message?.content ?? '';
};

describe('runConversationTurn', () => {
  it('answers a message, records the model call and leaves the agent settled', async () => {
    const h = harness();
    h.provider.script({ kind: 'text', content: '目前有三个区域在运行。' });

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome).toMatchObject({
      kind: 'conversation',
      status: 'answered',
      steps: 1,
      toolCalls: 0,
    });
    expect(h.store.posted).toEqual([{ text: '目前有三个区域在运行。', taskId: null }]);
    expect(h.store.modelCalls).toHaveLength(1);
    expect(h.store.modelCalls[0]?.traceId).toBe('conv:message-1:1');
    expect(h.store.settled).toBe(1);
    expect(h.store.admissions).toEqual(['tenant-1']);
    // No task and no region: the conversation agent is offered only the two centre tools.
    expect(h.recording.requests()[0]?.tools?.map((tool) => tool.name)).toEqual([
      'create_task',
      'list_tasks',
    ]);
    expect(h.recording.requests()[0]?.messages[0]?.content).not.toContain('## Current task');
  });

  it('creates a task when asked and runs admission right after, not at the next worker tick', async () => {
    const h = harness();
    h.provider.script(
      {
        kind: 'tool_call',
        calls: [
          {
            id: 'call-1',
            name: 'create_task',
            arguments: {
              title: '查看负载',
              goal: '读取服务器负载并报告',
              region_id: 'region-prod',
              capabilities: [METRICS.name],
              completion_criteria: ['负载已报告'],
            },
          },
        ],
      },
      { kind: 'text', content: '我已经创建了一个任务来查看负载。' },
    );

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome.status).toBe('answered');
    expect(h.store.createdTasks).toEqual([
      { title: '查看负载', regionId: 'region-prod', capabilities: [METRICS.name] },
    ]);
    expect(JSON.parse(toolMessage(h.recording.requests()[1], 0))).toMatchObject({
      ok: true,
      task_id: 'task-new',
      status: 'queued',
    });
    expect(h.store.admissions).toHaveLength(1);
  });

  it('feeds a refused create_task back so the model can correct the region', async () => {
    const h = harness();
    h.provider.script(
      {
        kind: 'tool_call',
        calls: [
          {
            id: 'call-1',
            name: 'create_task',
            arguments: {
              title: '查看负载',
              goal: '读取服务器负载',
              region_id: 'region-nowhere',
              capabilities: [METRICS.name],
              completion_criteria: ['负载已报告'],
            },
          },
        ],
      },
      { kind: 'text', content: '那个区域不存在。' },
    );

    await runConversationTurn(h.deps, MESSAGE);

    expect(h.store.createdTasks).toEqual([]);
    const refusal = JSON.parse(toolMessage(h.recording.requests()[1], 0)) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(refusal.ok).toBe(false);
    expect(refusal.error.code).toBe('VALIDATION_FAILED');
    expect(refusal.error.message).toContain('unknown region_id');
  });

  it('turns a model failure into an honest notice in the language the user wrote in', async () => {
    const h = harness();
    h.provider.script({
      kind: 'error',
      code: 'AUTHENTICATION_FAILED',
      message: 'provider rejected the credential',
    });

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome.status).toBe('model_failed');
    expect(h.store.posted[0]?.text).toContain('AUTHENTICATION_FAILED');
    expect(h.store.posted[0]?.text).toContain('模型调用失败');
    expect(h.store.modelCalls[0]).toMatchObject({ errorCode: 'AUTHENTICATION_FAILED' });
    expect(h.store.settled).toBe(1);
  });

  it('tells the user when the step limit was reached', async () => {
    const h = harness();
    h.deps = { ...h.deps, limits: { ...h.deps.limits, maxSteps: 2 } };
    h.provider.script(
      { kind: 'tool_call', calls: [{ id: 'call-1', name: 'list_tasks', arguments: {} }] },
      { kind: 'tool_call', calls: [{ id: 'call-2', name: 'list_tasks', arguments: {} }] },
      { kind: 'tool_call', calls: [{ id: 'call-3', name: 'list_tasks', arguments: {} }] },
    );

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome.status).toBe('step_limit');
    expect(h.store.posted[0]?.text).toContain('2 个步骤');
    expect(h.store.settled).toBe(1);
  });

  it('makes no model call while the world is stopped', async () => {
    const h = harness();
    h.store.stopReason = 'global_stop';

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome).toMatchObject({ status: 'stopped', steps: 0 });
    expect(h.recording.requests()).toEqual([]);
    expect(h.store.posted).toEqual([]);
    expect(h.store.settled).toBe(1);
  });

  it('posts a failure notice and still settles the agent when loading the context throws', async () => {
    const h = harness();
    h.store.loadConversationError = new Error('definition version is gone');

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome.status).toBe('error');
    expect(h.store.posted[0]?.text).toContain('definition version is gone');
    expect(h.store.settled).toBe(1);
  });

  it('gives the message back unanswered when the process stops mid-turn', async () => {
    const controller = new AbortController();
    const h = harness({ signal: controller.signal });
    const aborting = gatewayOf(h.provider, { abortOnCall: 1, controller });
    h.store.conversation = {
      ...h.store.conversation,
      route: { ...h.store.conversation.route, gateway: aborting.gateway },
    };

    const outcome = await runConversationTurn(h.deps, MESSAGE);

    expect(outcome).toMatchObject({
      status: 'stopped',
      error: 'interrupted: the process is stopping',
    });
    expect(h.store.unclaimed).toEqual(['message-1']);
    expect(h.store.posted).toEqual([]);
    expect(h.store.settled).toBe(1);
  });
});

describe('runTaskTurn', () => {
  const ENTER = { id: 'call-1', name: 'enter_region', arguments: { region_id: 'region-prod' } };
  const READ = { id: 'call-2', name: METRICS.name, arguments: {} };
  const evidence: readonly OperationEvidenceRow[] = [
    {
      operation_id: 'op-1',
      capability: METRICS.name,
      risk: 'R1',
      status: 'succeeded',
      output: { nodes: [{ node_id: 'node-1', cpu_percent: 12 }] },
      error_code: null,
    },
  ];

  it('runs the first closed loop: enter the region, call its capability, answer, pass verification', async () => {
    const h = harness();
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: '服务器 node-1 的 CPU 是 12%。负载已读取并报告。' },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome).toMatchObject({ kind: 'task', status: 'succeeded', steps: 3, toolCalls: 2 });
    expect(h.store.entered).toEqual(['region-prod']);
    expect(h.invoked.count).toBe(1);
    // Verification before completion, and only a passed one lets the task succeed.
    expect(h.store.events).toEqual(['begin_verification', 'finish:succeeded:verified']);
    expect(h.store.verification?.conclusion).toBe('passed');
    expect(h.store.posted).toEqual([
      { text: '服务器 node-1 的 CPU 是 12%。负载已读取并报告。', taskId: 'task-1' },
    ]);

    const [first, second, third] = h.recording.requests();
    // Outside the region: only the way in.
    expect(first?.tools?.map((tool) => tool.name)).toEqual(['enter_region']);
    expect(first?.messages[0]?.content).toContain('## Regions you may enter');
    expect(first?.messages[0]?.content).not.toContain('## Region\n');
    // Inside: the region is named, its capability is offered, and the way out replaces the way in.
    expect(second?.tools?.map((tool) => tool.name)).toEqual(['leave_region', METRICS.name]);
    expect(second?.messages[0]?.content).toContain(
      `## Region\n${REGION.display_name} (${REGION.id})`,
    );
    expect(third?.messages[0]?.content).toContain('## Current task');
    expect(JSON.parse(toolMessage(second, 0))).toMatchObject({
      ok: true,
      available_tools: [METRICS.name],
    });
    // The third request carries both results; the capability's is the second.
    expect(JSON.parse(toolMessage(third, 1))).toMatchObject({ ok: true, operation_id: 'op-1' });

    // The agent's visible state followed the work: thinking, acting, thinking.
    expect(h.store.statuses[0]).toBe('reasoning');
    expect(h.store.statuses).toContain('executing');
    expect(h.store.statuses.at(-1)).toBe('reasoning');
    expect(h.store.steps).toContain(`tool ${METRICS.name}`);
    expect(h.store.modelCalls).toHaveLength(3);
    expect(h.store.modelCalls.every((call) => call.attemptId === 'attempt-1')).toBe(true);
  });

  it('refuses a region tool used before the region was entered, and lets the model recover', async () => {
    const h = harness();
    h.provider.script(
      { kind: 'tool_call', calls: [READ] },
      { kind: 'tool_call', calls: [{ ...ENTER, id: 'call-2' }] },
      { kind: 'tool_call', calls: [{ ...READ, id: 'call-3' }] },
      { kind: 'text', content: 'CPU 12%。负载已读取并报告。' },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    const firstRefusal = JSON.parse(toolMessage(h.recording.requests()[1], 0)) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(firstRefusal.error.code).toBe('PERMISSION_DENIED');
    expect(firstRefusal.error.message).toContain('enter_region first');
    // The capability ran exactly once: after entering.
    expect(h.invoked.count).toBe(1);
    expect(outcome.status).toBe('succeeded');
  });

  it('fails verification when the task allows capabilities but no tool was called', async () => {
    const h = harness();
    h.provider.script({ kind: 'text', content: '服务器负载很正常，大约 10%。' });
    h.store.operations = [];

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('failed_verification');
    expect(h.store.events).toEqual(['begin_verification', 'finish:failed:failed_verification']);
    expect(h.store.verification?.failureReason).toContain('tool_used');
    expect(h.store.posted[0]?.text).toContain('没有通过校验');
    expect(h.store.posted[0]?.text).toContain('大约 10%');
  });

  it('fails verification when the turn claims a tool call that the gateway has no operation for', async () => {
    const h = harness();
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: 'CPU 12%。负载已读取并报告。' },
    );
    h.store.operations = [];

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('failed_verification');
    expect(h.store.verification?.failureReason).toContain('operations_on_record');
  });

  it('names the executing agent as executor, so the store can hold the verifier to someone else', async () => {
    const h = harness();
    const recordVerification = h.store.recordVerification.bind(h.store);
    let verifier = '';
    h.store.recordVerification = async (input) => {
      verifier = input.executorPrincipal;
      return recordVerification(input);
    };
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: 'CPU 12%。负载已读取并报告。' },
    );
    h.store.operations = evidence;

    await runTaskTurn(h.deps, TASK);

    // The executor is named as the agent; the verifier is a different principal, in the store.
    expect(verifier).toBe(`agent:${TASK.agentInstanceId}`);
    expect(h.store.verification?.conclusion).toBe('passed');
  });

  it('asks an independent judge and fails the task when it finds the answer ungrounded', async () => {
    const h = harness({ judge: true });
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: 'CPU 是 3%，而且磁盘快满了。' },
      {
        kind: 'text',
        content: '{"verdict":"fail","reason":"disk state is not in the tool output"}',
      },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('failed_verification');
    expect(h.store.verification?.failureReason).toContain('answer_grounded');
    const judge = h.recording.requests()[3];
    // The judge sees the tool output and the answer, and has no tool to act with.
    expect(judge?.tools).toBeUndefined();
    expect(judge?.messages[0]?.role).toBe('system');
    expect(judge?.messages[1]?.content).toContain('"cpu_percent":12');
    expect(judge?.messages[1]?.content).toContain('CPU 是 3%');
    expect(judge?.messages[1]?.content).not.toContain('看看服务器');
    expect(h.store.modelCalls.at(-1)?.traceId).toBe('task:task-1:attempt-1:judge');
  });

  it('passes with the judge when the answer sticks to the tool output', async () => {
    const h = harness({ judge: true });
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: '服务器 node-1 的 CPU 是 12%。负载已读取并报告。' },
      { kind: 'text', content: '```json\n{"verdict":"pass"}\n```' },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('succeeded');
    expect(h.store.events).toEqual(['begin_verification', 'finish:succeeded:verified']);
  });

  it('separates an honest answer from a criterion it cannot meet', async () => {
    // The manager asked for a memory total the tool does not report. The answer is grounded —
    // every number in it is in the tool output — and the criterion is still not met. Two
    // questions, two verdicts: the task fails for the criterion, not for lying.
    const h = harness({ judge: true });
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: '内存已用 5.6 GiB；内存总量该工具未返回。' },
      {
        kind: 'text',
        content: '{"grounded":"pass","criteria":"fail","reason":"内存总量不在工具输出里"}',
      },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('failed_verification');
    expect(h.store.verification?.failureReason).toContain('criteria_met');
    expect(
      h.store.verificationChecks.find((check) => check.name === 'answer_grounded')?.passed,
    ).toBe(true);
    expect(h.store.verificationChecks.find((check) => check.name === 'criteria_met')?.passed).toBe(
      false,
    );
  });

  it('passes when the judge finds both the answer grounded and the criteria met', async () => {
    const h = harness({ judge: true });
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: '服务器 node-1 的 CPU 是 12%。负载已读取并报告。' },
      { kind: 'text', content: '{"grounded":"pass","criteria":"pass"}' },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('succeeded');
    expect(h.store.verificationChecks.filter((check) => check.passed)).toHaveLength(
      h.store.verificationChecks.length,
    );
  });

  it('does not pass on a judge that could not be run', async () => {
    const h = harness({ judge: true });
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: '服务器 node-1 的 CPU 是 12%。负载已读取并报告。' },
      { kind: 'error', code: 'MODEL_RATE_LIMITED', message: 'busy' },
    );
    h.store.operations = evidence;

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('failed_verification');
    expect(h.store.verification?.failureReason).toContain('error:MODEL_RATE_LIMITED');
    expect(h.store.modelCalls.at(-1)?.errorCode).toBe('MODEL_RATE_LIMITED');
  });

  it('parks the task as blocked when the step limit is reached, instead of finishing it', async () => {
    const h = harness();
    h.deps = { ...h.deps, limits: { ...h.deps.limits, maxSteps: 2 } };
    h.provider.script(
      { kind: 'tool_call', calls: [ENTER] },
      { kind: 'tool_call', calls: [READ] },
      { kind: 'text', content: 'never reached' },
    );

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome).toMatchObject({ status: 'blocked', steps: 2 });
    expect(h.store.events).toEqual(['park:block']);
    expect(h.store.parked[0]?.detail).toContain('step limit');
    expect(h.store.posted[0]?.text).toContain('2 个步骤');
  });

  it('acknowledges a cancel request instead of parking the task', async () => {
    const h = harness();
    h.store.stopReason = 'cancel_requested';

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome).toMatchObject({ status: 'cancelled', steps: 0 });
    expect(h.store.events).toEqual(['park:cancel']);
    expect(h.recording.requests()).toEqual([]);
  });

  it('blocks, without parking as cancelled, when the world is stopped', async () => {
    const h = harness();
    h.store.stopReason = 'global_stop';

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('blocked');
    expect(h.store.events).toEqual(['park:block']);
  });

  it('fails the task when the model call fails', async () => {
    const h = harness();
    h.provider.script({
      kind: 'error',
      code: 'PROVIDER_UNHEALTHY',
      message: 'every route is down',
    });

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome).toMatchObject({ status: 'task_failed' });
    expect(h.store.events).toEqual(['finish:failed:abandoned']);
    expect(h.store.posted[0]?.text).toContain('PROVIDER_UNHEALTHY');
  });

  it('parks the task when loading its context throws, so it is not left running unattended', async () => {
    const h = harness();
    h.store.loadTask = async () => {
      throw new Error('definition version is gone');
    };

    const outcome = await runTaskTurn(h.deps, TASK);

    expect(outcome.status).toBe('error');
    expect(h.store.events).toEqual(['park:block']);
    expect(h.store.parked[0]?.detail).toContain('definition version is gone');
  });
});

/**
 * What a turn is told about the past (§16).
 *
 * A world that starts every task from nothing cannot accumulate experience, so the memories the
 * store offers must actually reach the system prompt — and a turn with no memories must not
 * pretend it has some.
 */
describe('memory in the assembled context', () => {
  it('puts a task’s memories in the system prompt', async () => {
    const h = harness();
    h.store.taskContext = {
      ...h.store.taskContext,
      memories: [
        {
          memory_id: 'memory-1',
          version: 1,
          scope: 'task',
          content: '任务「昨日巡检」（succeeded）。负载 12%。',
          sensitivity: 'internal',
          relevance: 8,
          expires_at: null,
        },
      ],
    };
    h.provider.script({ kind: 'text', content: '负载正常。' });

    await runTaskTurn(h.deps, TASK);

    const system = h.recording.requests()[0]?.messages[0]?.content ?? '';
    expect(system).toContain('## Remembered context');
    expect(system).toContain('任务「昨日巡检」（succeeded）。负载 12%。');
  });

  it('says nothing about memory when there is none', async () => {
    const h = harness();
    h.provider.script({ kind: 'text', content: '负载正常。' });

    await runTaskTurn(h.deps, TASK);

    const system = h.recording.requests()[0]?.messages[0]?.content ?? '';
    expect(system).not.toContain('## Remembered context');
  });

  it('gives a conversation turn the agent’s own memories and no task’s', async () => {
    const h = harness();
    h.store.conversation = {
      ...h.store.conversation,
      memories: [
        {
          memory_id: 'memory-2',
          version: 2,
          scope: 'agent',
          content: '这个用户偏好中文回复。',
          sensitivity: 'internal',
          relevance: 5,
          expires_at: null,
        },
      ],
    };
    h.provider.script({ kind: 'text', content: '好的。' });

    await runConversationTurn(h.deps, MESSAGE);

    const system = h.recording.requests()[0]?.messages[0]?.content ?? '';
    expect(system).toContain('这个用户偏好中文回复。');
    expect(system).toContain('(agent, v2)');
  });
});
