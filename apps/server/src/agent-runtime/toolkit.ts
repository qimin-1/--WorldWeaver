/**
 * The tools of one turn (WH-SPEC-001 §10.3, §11.2, §8.5).
 *
 * An agent sees the centre's own tools plus, once it is inside a region, that region's
 * capabilities. This module builds the kit `runAgentTurn` talks to and keeps the one piece of
 * state a turn carries: the presence session. Everything the model is allowed to see follows
 * from it —
 *
 *  - a conversation agent (no task) sees `create_task` and `list_tasks`, and no capability at all;
 *  - a task agent outside every region sees `enter_region` and nothing else;
 *  - inside a region it sees `leave_region` and the capabilities the session granted.
 *
 * The list is the first filter (§11.2): what is not in it is not in the request. It is not the
 * boundary. Every capability call still goes through `invokeTool`, which re-checks the task
 * allowance, the session, approval and leases against the database — so a model that names a
 * tool it was never shown is refused by the gateway, not by the absence of the tool.
 */

import type { ToolCall, ToolSchema } from '@world-harness/models';
import {
  BASE_TOOL_CREATE_TASK,
  BASE_TOOL_ENTER_REGION,
  BASE_TOOL_LEAVE_REGION,
  BASE_TOOL_LIST_TASKS,
  type RegionEntry,
  type ToolKit,
  type ToolRunResult,
} from '@world-harness/agents';
import {
  invokeTool,
  type CapabilityDefinition,
  type GatewayPorts,
  type ProviderOutcome,
} from '@world-harness/capabilities';
import { ProtocolError } from '@world-harness/protocol';
import type { PresenceSession } from '@world-harness/regions';

import type { ToolkitActions } from './types.js';

/** A capability the centre can execute itself, as offered to the model and to the gateway. */
export interface CapabilityExecutorEntry {
  readonly definition: CapabilityDefinition;
  /** JSON Schema of the arguments object, sent to the model as the tool's parameters. */
  readonly parameters: Readonly<Record<string, unknown>>;
  /** The catalogue row id in the tenant: what operations and leases refer to. */
  readonly capabilityId: string;
  invoke(call: {
    readonly parameters: Record<string, unknown>;
    readonly resourceKey: string;
    readonly preWriteCheck: () => Promise<void>;
    readonly signal: AbortSignal;
  }): Promise<ProviderOutcome>;
}

export interface ToolkitContext {
  readonly tenantId: string;
  readonly agentInstanceId: string;
  /** `null` for a conversation turn. */
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly tracePrefix: string;
  /**
   * For a task: the regions it may be run in. For a conversation: every region, which is what
   * `create_task` checks a region id against.
   */
  readonly regions: readonly RegionEntry[];
  readonly executors: ReadonlyMap<string, CapabilityExecutorEntry>;
  readonly ports: GatewayPorts;
  readonly actions: ToolkitActions;
}

export interface AgentToolkit {
  readonly kit: ToolKit;
  /** The presence session the agent holds right now, or `null` while it is outside every region. */
  session(): PresenceSession | null;
  region(): RegionEntry | null;
}

function textArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', `argument ${key} must be a non-empty string`);
  }
  return value.trim();
}

function listArg(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  const valid =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.trim().length > 0);
  if (!valid) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `argument ${key} must be a non-empty list of strings`,
    );
  }
  return (value as string[]).map((item) => item.trim());
}

function ok(body: Record<string, unknown>): ToolRunResult {
  return { ok: true, content: JSON.stringify({ ok: true, ...body }) };
}

/** A refusal or a failure the model can read and act on. Never throws. */
function refused(err: unknown, capability: string | undefined): ToolRunResult {
  const code = err instanceof ProtocolError ? err.code : 'INTERNAL';
  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    content: JSON.stringify({ ok: false, error: { code, message } }),
    errorCode: code,
    ...(capability === undefined ? {} : { capability }),
  };
}

export function createToolkit(context: ToolkitContext): AgentToolkit {
  let session: PresenceSession | null = null;
  let region: RegionEntry | null = null;

  const capabilityTools = (): ToolSchema[] => {
    if (session === null) return [];
    const tools: ToolSchema[] = [];
    for (const name of session.allowedCapabilities) {
      const entry = context.executors.get(name);
      if (entry === undefined) continue;
      tools.push({
        name,
        description: entry.definition.description,
        parameters: entry.parameters,
      });
    }
    return tools;
  };

  const baseTools = (): ToolSchema[] => {
    if (context.taskId === null) return [BASE_TOOL_CREATE_TASK, BASE_TOOL_LIST_TASKS];
    // A task agent moves between regions; a conversation agent has no task to enter with.
    if (context.regions.length === 0) return [];
    return [session === null ? BASE_TOOL_ENTER_REGION : BASE_TOOL_LEAVE_REGION];
  };

  const enter = async (call: ToolCall): Promise<ToolRunResult> => {
    if (context.taskId === null || context.attemptId === null) {
      throw new ProtocolError(
        'PERMISSION_DENIED',
        'only an agent running a task can enter a region',
      );
    }
    if (session !== null) {
      throw new ProtocolError('VALIDATION_FAILED', 'already in a region; call leave_region first');
    }
    const regionId = textArg(call.arguments, 'region_id');
    const allowed = context.regions.find((candidate) => candidate.id === regionId);
    if (allowed === undefined) {
      throw new ProtocolError('PERMISSION_DENIED', 'the task does not allow this region', {
        details: { allowed_region_ids: context.regions.map((candidate) => candidate.id) },
      });
    }
    const entered = await context.actions.enterRegion({ regionId });
    session = entered.session;
    region = entered.region;
    return ok({
      region: { id: region.id, display_name: region.display_name },
      available_tools: capabilityTools().map((tool) => tool.name),
    });
  };

  const leave = async (): Promise<ToolRunResult> => {
    if (session === null) {
      throw new ProtocolError('VALIDATION_FAILED', 'not in a region');
    }
    await context.actions.leaveRegion(session.id);
    session = null;
    region = null;
    return ok({ left: true });
  };

  const create = async (call: ToolCall): Promise<ToolRunResult> => {
    if (context.taskId !== null) {
      throw new ProtocolError('PERMISSION_DENIED', 'an agent running a task does not create tasks');
    }
    const regionId = textArg(call.arguments, 'region_id');
    if (!context.regions.some((candidate) => candidate.id === regionId)) {
      throw new ProtocolError('VALIDATION_FAILED', 'unknown region_id', {
        details: { region_ids: context.regions.map((candidate) => candidate.id) },
      });
    }
    const created = await context.actions.createTask({
      title: textArg(call.arguments, 'title'),
      goal: textArg(call.arguments, 'goal'),
      regionId,
      capabilities: listArg(call.arguments, 'capabilities'),
      completionCriteria: listArg(call.arguments, 'completion_criteria'),
    });
    return ok({ task_id: created.taskId, status: created.status });
  };

  const list = async (call: ToolCall): Promise<ToolRunResult> => {
    const raw = call.arguments['limit'];
    const limit =
      raw === undefined ? 5 : typeof raw === 'number' && Number.isInteger(raw) ? raw : Number.NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'argument limit must be an integer from 1 to 20',
      );
    }
    return ok({ tasks: await context.actions.listTasks(limit) });
  };

  const capability = async (
    call: ToolCall,
    step: number,
    entry: CapabilityExecutorEntry,
  ): Promise<ToolRunResult> => {
    const active = session;
    if (active === null || context.taskId === null || context.attemptId === null) {
      throw new ProtocolError(
        'PERMISSION_DENIED',
        'this tool belongs to a region; call enter_region first',
      );
    }
    if (!active.allowedCapabilities.includes(call.name)) {
      throw new ProtocolError(
        'PERMISSION_DENIED',
        'this capability is not part of the presence session',
      );
    }
    const problems = context.ports.validateArgs(entry.definition, call.arguments);
    if (problems.length > 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `arguments do not match: ${problems.join('; ')}`,
        {
          details: { capability: call.name, problems: [...problems] },
        },
      );
    }

    // One key per model call, so a retried turn reports the original operation instead of
    // repeating a side effect (§12.5).
    const callKey = `${context.tracePrefix}:${step}:${call.id}`;
    const result = await invokeTool(
      {
        tenantId: context.tenantId,
        principalId: `agent:${context.agentInstanceId}`,
        agentInstanceId: context.agentInstanceId,
        taskId: context.taskId,
        attemptId: context.attemptId,
        presenceSessionId: active.id,
        capabilityId: entry.capabilityId,
        args: call.arguments,
        traceId: callKey,
        idempotencyKey: callKey,
      },
      { invokeCapability: (invocation) => entry.invoke(invocation) },
      context.ports,
      { capability: entry.definition },
    );

    if (result.providerStatus === 'succeeded') {
      return {
        ok: true,
        content: JSON.stringify({
          ok: true,
          operation_id: result.operationId,
          output: result.output,
        }),
        operationId: result.operationId,
        capability: call.name,
      };
    }
    const code =
      result.providerStatus === 'unknown' ? 'RESULT_UNKNOWN' : (result.errorCode ?? 'TOOL_FAILED');
    return {
      ok: false,
      content: JSON.stringify({
        ok: false,
        operation_id: result.operationId,
        error: {
          code,
          message:
            result.providerStatus === 'unknown'
              ? 'the result could not be established; read it again before relying on it'
              : 'the capability reported a failure',
        },
      }),
      operationId: result.operationId,
      capability: call.name,
      errorCode: code,
    };
  };

  return {
    session: () => session,
    region: () => region,
    kit: {
      visibleTools: () => [...baseTools(), ...capabilityTools()],
      async run(call, { step }) {
        try {
          switch (call.name) {
            case BASE_TOOL_ENTER_REGION.name:
              return await enter(call);
            case BASE_TOOL_LEAVE_REGION.name:
              return await leave();
            case BASE_TOOL_CREATE_TASK.name:
              return await create(call);
            case BASE_TOOL_LIST_TASKS.name:
              return await list(call);
            default: {
              const entry = context.executors.get(call.name);
              if (entry === undefined) {
                throw new ProtocolError('VALIDATION_FAILED', `unknown tool ${call.name}`, {
                  details: { tool: call.name },
                });
              }
              return await capability(call, step, entry);
            }
          }
        } catch (err) {
          return refused(err, context.executors.get(call.name)?.definition.name);
        }
      },
    },
  };
}
