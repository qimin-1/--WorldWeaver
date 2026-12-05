/**
 * The tools of one turn (WH-SPEC-001 §10.3, §11.2).
 *
 * What the model is shown follows from where the agent is, and what it can run follows from the
 * gateway. The tests walk the same order a task does: outside the region, inside it, and the
 * calls that try to skip a step.
 */

import { describe, expect, it } from 'vitest';

import type { ToolRunResult } from '@world-harness/agents';
import {
  BUILTIN_CAPABILITIES,
  type CallContext,
  type GatewayPorts,
} from '@world-harness/capabilities';
import { ProtocolError } from '@world-harness/protocol';

import { createToolkit, type CapabilityExecutorEntry, type ToolkitContext } from './toolkit.js';
import type { ToolkitActions } from './types.js';

const METRICS = BUILTIN_CAPABILITIES.find(
  (capability) => capability.name === 'server.metrics.read.v1',
)!;
const LOGS = BUILTIN_CAPABILITIES.find((capability) => capability.name === 'server.logs.read.v1')!;

const REGION = { id: 'region-prod', display_name: '服务机房', state: 'active' };

function harness(options: { taskId?: string | null; regions?: boolean } = {}) {
  const calls: string[] = [];
  const ctxCalls: CallContext[] = [];
  const invocations: { parameters: Record<string, unknown> }[] = [];
  const validated: string[] = [];

  const ports: GatewayPorts = {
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
    validateArgs: (capability, args) => {
      validated.push(capability.name);
      return typeof args['node_id'] === 'number' ? ['/node_id: must be string'] : [];
    },
    authorizeTaskCapability: async (ctx) => {
      ctxCalls.push(ctx);
    },
    checkPresence: async () => {},
    checkApproval: async () => {
      throw new ProtocolError('APPROVAL_REQUIRED', 'gated');
    },
    findOperation: async () => null,
    createOperation: async () => 'op-1',
    recordProviderOperationId: async () => {},
    settleOperation: async () => {},
    assertProviderHealthy: async () => {},
    hashArgs: () => 'hash',
  };

  const entry = (definition: typeof METRICS): CapabilityExecutorEntry => ({
    definition,
    parameters: { type: 'object', properties: { node_id: { type: 'string' } } },
    capabilityId: `cap:${definition.name}`,
    invoke: async ({ parameters }) => {
      invocations.push({ parameters });
      return { kind: 'succeeded', output: { node: parameters['node_id'] ?? 'all' } };
    },
  });
  const executors = new Map<string, CapabilityExecutorEntry>([
    [METRICS.name, entry(METRICS)],
    [LOGS.name, entry(LOGS)],
  ]);

  const actions: ToolkitActions = {
    enterRegion: async ({ regionId }) => {
      calls.push(`enter:${regionId}`);
      return {
        session: {
          id: 'session-1',
          regionId,
          taskId: options.taskId ?? 'task-1',
          agentInstanceId: 'agent-1',
          purpose: 'worker',
          allowedCapabilities: [METRICS.name],
          dataScope: {},
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          policyVersion: 1,
        },
        region: REGION,
      };
    },
    leaveRegion: async (sessionId) => {
      calls.push(`leave:${sessionId}`);
    },
    createTask: async (input) => {
      calls.push(`create:${input.regionId}`);
      return { taskId: 'task-new', status: 'queued' };
    },
    listTasks: async (limit) => {
      calls.push(`list:${limit}`);
      return [
        {
          task_id: 'task-old',
          title: '旧任务',
          status: 'succeeded',
          created_at: '2026-12-05T00:00:00.000Z',
        },
      ];
    },
  };

  const context: ToolkitContext = {
    tenantId: 'tenant-1',
    agentInstanceId: 'agent-1',
    taskId: options.taskId === undefined ? 'task-1' : options.taskId,
    attemptId: options.taskId === null ? null : 'attempt-1',
    tracePrefix: 'task:task-1:attempt-1',
    regions: options.regions === false ? [] : [REGION],
    executors,
    ports,
    actions,
  };

  const toolkit = createToolkit(context);
  const run = async (name: string, args: Record<string, unknown> = {}): Promise<ToolRunResult> =>
    toolkit.kit.run({ id: `call-${name}`, name, arguments: args }, { step: 1 });
  const names = (): readonly string[] => toolkit.kit.visibleTools().map((tool) => tool.name);

  return { toolkit, run, names, calls, ctxCalls, invocations, validated };
}

describe('createToolkit', () => {
  it('offers a task agent only the way in until it has entered a region', () => {
    const h = harness();
    expect(h.names()).toEqual(['enter_region']);
  });

  it('offers a conversation agent the centre tools and no capability', () => {
    const h = harness({ taskId: null });
    expect(h.names()).toEqual(['create_task', 'list_tasks']);
  });

  it('offers a task with no region nothing at all', () => {
    expect(harness({ regions: false }).names()).toEqual([]);
  });

  it('reveals the region capabilities and the way out once the agent has entered', async () => {
    const h = harness();
    const result = await h.run('enter_region', { region_id: 'region-prod' });

    expect(result.ok).toBe(true);
    expect(JSON.parse(result.content)).toEqual({
      ok: true,
      region: { id: 'region-prod', display_name: '服务机房' },
      available_tools: [METRICS.name],
    });
    expect(h.toolkit.region()).toEqual(REGION);
    expect(h.names()).toEqual(['leave_region', METRICS.name]);
    // The session granted one capability; the other is implemented but not granted.
    expect(h.names()).not.toContain(LOGS.name);
  });

  it('refuses a region the task does not allow, and a second entry', async () => {
    const h = harness();
    const refused = await h.run('enter_region', { region_id: 'region-lab' });
    expect(refused).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

    await h.run('enter_region', { region_id: 'region-prod' });
    const again = await h.run('enter_region', { region_id: 'region-prod' });
    expect(again).toMatchObject({ ok: false, errorCode: 'VALIDATION_FAILED' });
    expect(h.calls).toEqual(['enter:region-prod']);
  });

  it('takes the capabilities away again on leaving', async () => {
    const h = harness();
    await h.run('enter_region', { region_id: 'region-prod' });
    const left = await h.run('leave_region');

    expect(left.ok).toBe(true);
    expect(h.toolkit.session()).toBeNull();
    expect(h.names()).toEqual(['enter_region']);
    expect(h.calls).toEqual(['enter:region-prod', 'leave:session-1']);
  });

  it('refuses a capability before the region was entered, and runs it through the gateway after', async () => {
    const h = harness();
    const early = await h.run(METRICS.name, { node_id: 'node-1' });
    expect(early).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(JSON.parse(early.content)).toMatchObject({
      error: { message: expect.stringContaining('enter_region first') },
    });

    await h.run('enter_region', { region_id: 'region-prod' });
    const result = await h.run(METRICS.name, { node_id: 'node-1' });

    expect(result).toMatchObject({ ok: true, operationId: 'op-1', capability: METRICS.name });
    expect(JSON.parse(result.content)).toEqual({
      ok: true,
      operation_id: 'op-1',
      output: { node: 'node-1' },
    });
    // The gateway was asked: arguments validated (once here so the model gets the problems
    // spelled out, once more by the pipeline itself), task authorisation checked.
    expect(h.validated).toEqual([METRICS.name, METRICS.name]);
    expect(h.ctxCalls[0]).toMatchObject({
      tenantId: 'tenant-1',
      principalId: 'agent:agent-1',
      taskId: 'task-1',
      attemptId: 'attempt-1',
      presenceSessionId: 'session-1',
      capabilityId: `cap:${METRICS.name}`,
      idempotencyKey: 'task:task-1:attempt-1:1:call-server.metrics.read.v1',
    });
  });

  it('refuses a capability the session did not grant, even though it is implemented', async () => {
    const h = harness();
    await h.run('enter_region', { region_id: 'region-prod' });

    const result = await h.run(LOGS.name, {});

    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(h.validated).toEqual([]);
  });

  it('refuses arguments the schema rejects before anything is dispatched', async () => {
    const h = harness();
    await h.run('enter_region', { region_id: 'region-prod' });

    const result = await h.run(METRICS.name, { node_id: 42 });

    expect(result).toMatchObject({ ok: false, errorCode: 'VALIDATION_FAILED' });
    expect(h.ctxCalls).toEqual([]);
    expect(h.invocations).toEqual([]);
  });

  it('treats a conversation agent as unable to enter a region or run a capability', async () => {
    const h = harness({ taskId: null });
    const enter = await h.run('enter_region', { region_id: 'region-prod' });
    const read = await h.run(METRICS.name, {});

    expect(enter).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(read).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(h.calls).toEqual([]);
  });

  it('names an unknown tool as a validation failure instead of crashing the turn', async () => {
    const h = harness();
    const result = await h.run('restart.everything', {});

    expect(result).toMatchObject({ ok: false, errorCode: 'VALIDATION_FAILED' });
    expect(JSON.parse(result.content)).toMatchObject({
      error: { message: 'unknown tool restart.everything' },
    });
  });
});
