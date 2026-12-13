/**
 * Turn orchestration (WH-SPEC-001 §8.3, §8.5, §12.3, §13).
 *
 * Two kinds of turn, and this module is what happens around each one — `runAgentTurn` is the
 * loop inside:
 *
 *  - **Conversation.** A free agent answers a message from its inbox. It holds no task and no
 *    region, so it can talk, create tasks and look at tasks. Whatever the turn's outcome, the
 *    agent ends up idle again and the user sees either the answer or an honest notice.
 *  - **Task.** A dispatched task is run: the agent enters a region, uses its tools, answers.
 *    Then comes the part the model has no say in — the answer is checked against the gateway's
 *    own operation rows, optionally by an independent judge, and only a passed verification
 *    lets the task be marked succeeded (§4.4, §13).
 *
 * The rule for every failure path here: a claimed task is never left `running` with nobody
 * running it. It is finished, parked as `blocked`, or acknowledged as cancelled.
 */

import {
  contextLimitsForWindow,
  conversationNote,
  regionsYouMayEnterNote,
  roleGuidance,
  runAgentTurn,
  type AssembleInput,
  type ContextLimits,
  type TurnLimits,
  type TurnResult,
  type TurnInputSource,
} from '@world-harness/agents';
import type { GatewayPorts } from '@world-harness/capabilities';
import { ProtocolError } from '@world-harness/protocol';

import type { CapabilityExecutorEntry } from './toolkit.js';
import { createToolkit } from './toolkit.js';
import type {
  ClaimedMessage,
  ClaimedTask,
  ModelRoute,
  TaskContext,
  TurnScope,
  TurnStore,
} from './types.js';
import {
  buildTurnChecks,
  judgeMessages,
  judgeReason,
  parseJudgeVerdicts,
  requiredGradeFor,
  type OperationFact,
} from './verify.js';
import type { VerificationCheck } from '@world-harness/verification';

export interface TurnDeps {
  readonly store: TurnStore;
  readonly ports: GatewayPorts;
  /**
   * The capabilities the centre can run for this turn.
   *
   * The principal is the turn's own — `agent:<instance id>` — because a record a capability writes
   * must be attributable to the agent that asked for it, not to a generic system identity.
   */
  readonly executors: (
    tenantId: string,
    agentInstanceId: string,
  ) => Promise<ReadonlyMap<string, CapabilityExecutorEntry>>;
  readonly limits: TurnLimits;
  /** Whether a second, independent model call judges each task answer. */
  readonly judge: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
  readonly log?: (line: string) => void;
}

export type TurnEndStatus =
  | 'answered'
  | 'step_limit'
  | 'model_failed'
  | 'stopped'
  | 'succeeded'
  | 'failed_verification'
  | 'task_failed'
  | 'blocked'
  | 'cancelled'
  | 'error';

export interface TurnOutcome {
  readonly kind: 'conversation' | 'task';
  readonly status: TurnEndStatus;
  readonly steps: number;
  readonly toolCalls: number;
  /** Why a verification failed or a turn errored; `null` otherwise. */
  readonly error: string | null;
}

const NO_EXECUTORS: ReadonlyMap<string, CapabilityExecutorEntry> = new Map();

function describe(err: unknown): string {
  if (err instanceof ProtocolError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): string {
  return err instanceof ProtocolError ? err.code : 'INTERNAL';
}

/** The user's language, guessed from the script of what they wrote. */
function languageOf(text: string): 'zh' | 'en' {
  return /[\u3400-\u9fff]/.test(text) ? 'zh' : 'en';
}

/**
 * The prompt budget for a route, derived from the window the provider declared.
 *
 * Returns an empty object when the window is unknown, so the assembler keeps its own documented
 * default rather than a number invented here.
 */
function contextLimitsFor(route: {
  readonly maxContextTokens: number | null;
  readonly maxOutputTokens: number | null;
}): Partial<ContextLimits> {
  return (
    contextLimitsForWindow({
      maxContextTokens: route.maxContextTokens,
      maxOutputTokens: route.maxOutputTokens,
    }) ?? {}
  );
}

/** Run one turn and keep the agent's visible state and the usage ledger current as it goes. */
async function drive(
  deps: TurnDeps,
  scope: TurnScope,
  attemptId: string | null,
  tracePrefix: string,
  route: ModelRoute,
  toolkit: ReturnType<typeof createToolkit>,
  input: TurnInputSource,
): Promise<TurnResult> {
  // Bookkeeping must not end a turn: a failed status write is worth a log line, not a lost task.
  const keep = async (write: () => Promise<unknown>, what: string): Promise<void> => {
    try {
      await write();
    } catch (err) {
      deps.log?.(`agent runtime: could not record ${what}: ${describe(err)}`);
    }
  };

  return runAgentTurn(
    {
      gateway: route.gateway,
      toolkit: toolkit.kit,
      // Take the lower of the configured ceiling and what the model declares: asking a model for
      // more output than it can produce is a request the provider answers with an error.
      limits: {
        ...deps.limits,
        maxOutputTokens:
          route.maxOutputTokens === null
            ? deps.limits.maxOutputTokens
            : Math.min(deps.limits.maxOutputTokens, route.maxOutputTokens),
      },
      model: route.model,
      tracePrefix,
      remainingMinor: null,
      remainingBudget: () => deps.store.remainingBudget(scope),
      shouldStop: () => deps.store.shouldStop(scope),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      onEvent: async (event) => {
        switch (event.kind) {
          case 'model_started':
            await keep(() => deps.store.setAgentStatus(scope, 'reasoning', 'model call'), 'status');
            break;
          case 'model_finished':
            await keep(
              () =>
                deps.store.recordModelCall({
                  scope,
                  attemptId,
                  traceId: event.traceId,
                  providerSlug: route.providerSlug,
                  model: event.model,
                  usage: event.usage,
                  costMinor: event.costMinor,
                  errorCode: null,
                }),
              'model usage',
            );
            break;
          case 'model_failed':
            await keep(
              () =>
                deps.store.recordModelCall({
                  scope,
                  attemptId,
                  traceId: event.traceId,
                  providerSlug: route.providerSlug,
                  model: route.model,
                  usage: { inputTokens: 0, outputTokens: 0 },
                  costMinor: null,
                  errorCode: event.errorCode,
                }),
              'model usage',
            );
            break;
          case 'tool_started':
            await keep(
              () => deps.store.setAgentStatus(scope, 'executing', `tool ${event.call.name}`),
              'status',
            );
            await keep(() => deps.store.recordStep(scope, `tool ${event.call.name}`), 'step');
            break;
          case 'tool_finished':
            await keep(
              () => deps.store.setAgentStatus(scope, 'reasoning', 'tool returned'),
              'status',
            );
            await keep(
              () =>
                deps.store.recordStep(
                  scope,
                  `tool ${event.call.name}: ${event.result.ok ? 'ok' : (event.result.errorCode ?? 'failed')}`,
                ),
              'step',
            );
            break;
        }
      },
    },
    input,
  );
}

// ---------------------------------------------------------------------------
// Conversation
// ---------------------------------------------------------------------------

const NOTICES = {
  empty: { zh: '（模型没有返回内容。）', en: '(The model returned no content.)' },
  step_limit: {
    zh: '我用完了这一轮允许的 {steps} 个步骤，还没有得出结论。请把请求拆小一些。',
    en: 'I used the {steps} steps allowed for this turn without reaching a conclusion. Please break the request into smaller parts.',
  },
  model_failed: {
    zh: '模型调用失败（{code}）：{message}',
    en: 'The model call failed ({code}): {message}',
  },
} as const;

/** What the user is told when a conversation turn did not end in an answer. */
export function conversationNotice(result: TurnResult, language: 'zh' | 'en'): string {
  const fill = (template: string): string =>
    template
      .replace('{steps}', String(result.steps))
      .replace('{code}', result.error?.code ?? 'UNKNOWN')
      .replace('{message}', result.error?.message ?? '');
  switch (result.status) {
    case 'completed':
      return result.finalText.trim().length > 0 ? result.finalText : NOTICES.empty[language];
    case 'step_limit':
      return fill(NOTICES.step_limit[language]);
    case 'failed':
      return fill(NOTICES.model_failed[language]);
    case 'stopped':
      return '';
  }
}

export async function runConversationTurn(
  deps: TurnDeps,
  message: ClaimedMessage,
): Promise<TurnOutcome> {
  const scope: TurnScope = {
    tenantId: message.tenantId,
    agentInstanceId: message.agentInstanceId,
    taskId: null,
  };
  const tracePrefix = `conv:${message.id}`;
  const language = languageOf(message.body);
  let route: ModelRoute | null = null;

  try {
    const context = await deps.store.loadConversation(message);
    route = context.route;
    const guidance = roleGuidance(context.role.role);
    const toolkit = createToolkit({
      tenantId: message.tenantId,
      agentInstanceId: message.agentInstanceId,
      taskId: null,
      attemptId: null,
      tracePrefix,
      regions: context.regions,
      executors: NO_EXECUTORS,
      ports: deps.ports,
      actions: deps.store.toolkitActions({ ...scope, attemptId: null }),
    });

    const interrupted = 'interrupted: the process is stopping';
    let result: TurnResult;
    try {
      result = await drive(
        deps,
        scope,
        null,
        tracePrefix,
        context.route,
        toolkit,
        (): AssembleInput => ({
          role: {
            role: context.role.role,
            definition_version: context.role.definition_version,
            persona: guidance.persona,
            output_requirements: guidance.output_requirements,
          },
          tools: [],
          notes: conversationNote({ regions: context.regions, capabilities: context.capabilities }),
          user_message: { kind: message.kind, body: message.body },
          history: context.history,
          // What this agent already knows from its own past work. Scoped by the store before it
          // gets here; the assembler filters again on sensitivity and drops expired rows.
          memories: context.memories,
          max_sensitivity: context.route.maxSensitivity,
          // The budget comes from the model serving this turn, not from a constant. A flat cap
          // refused every turn of a long conversation against a model with a million-token window.
          ...contextLimitsFor(context.route),
        }),
      );
    } catch (err) {
      if (deps.signal?.aborted !== true) throw err;
      // Stopping the process cut the turn short: give the message back, unanswered is better
      // than half-answered, and it is answered after the restart.
      await deps.store
        .unclaimMessage(message.id)
        .catch((unclaimErr) => deps.log?.(describe(unclaimErr)));
      return {
        kind: 'conversation',
        status: 'stopped',
        steps: 0,
        toolCalls: 0,
        error: interrupted,
      };
    }

    if (deps.signal?.aborted === true) {
      await deps.store
        .unclaimMessage(message.id)
        .catch((unclaimErr) => deps.log?.(describe(unclaimErr)));
      return {
        kind: 'conversation',
        status: 'stopped',
        steps: result.steps,
        toolCalls: result.toolCalls.length,
        error: interrupted,
      };
    }

    const text = conversationNotice(result, language);
    if (text.length > 0) {
      await deps.store.postAssistant({
        scope,
        text,
        providerSlug: context.route.providerSlug,
        model: context.route.model,
        tracePrefix,
      });
    }
    return {
      kind: 'conversation',
      status:
        result.status === 'completed'
          ? 'answered'
          : result.status === 'step_limit'
            ? 'step_limit'
            : result.status === 'failed'
              ? 'model_failed'
              : 'stopped',
      steps: result.steps,
      toolCalls: result.toolCalls.length,
      error: result.error === null ? null : `${result.error.code}: ${result.error.message}`,
    };
  } catch (err) {
    if (deps.signal?.aborted === true) {
      await deps.store
        .unclaimMessage(message.id)
        .catch((unclaimErr) => deps.log?.(describe(unclaimErr)));
      return {
        kind: 'conversation',
        status: 'stopped',
        steps: 0,
        toolCalls: 0,
        error: 'interrupted: the process is stopping',
      };
    }
    deps.log?.(`agent runtime: conversation turn ${message.id} errored: ${describe(err)}`);
    try {
      await deps.store.postAssistant({
        scope,
        text:
          language === 'zh'
            ? `处理这条消息时出错了：${describe(err)}`
            : `Handling this message failed: ${describe(err)}`,
        providerSlug: route?.providerSlug ?? '',
        model: route?.model ?? '',
        tracePrefix,
      });
    } catch (postErr) {
      deps.log?.(`agent runtime: could not post the failure notice: ${describe(postErr)}`);
    }
    return { kind: 'conversation', status: 'error', steps: 0, toolCalls: 0, error: describe(err) };
  } finally {
    try {
      await deps.store.settleAgent(scope);
      // A task may have been created in this turn; start it now rather than at the next tick.
      await deps.store.admitQueued(message.tenantId);
    } catch (err) {
      deps.log?.(
        `agent runtime: could not settle agent ${message.agentInstanceId}: ${describe(err)}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

/** What the judge answered, and the sentence it gave for it. */
interface JudgeReading {
  readonly grounded: 'pass' | 'fail' | null;
  readonly criteria: 'pass' | 'fail' | null;
  readonly reason: string | null;
  /** The judge's whole reply, kept short, so a verdict can be read back later. */
  readonly reply: string;
}

/**
 * Ask an independent model call two questions: is the answer grounded in the tool output, and do
 * the tool calls meet the completion criteria?
 *
 * Either field is `null` when the judge could not be run or its reply could not be read, which the
 * caller turns into a failed check: a verification nobody could perform is not a pass.
 */
async function judgeAnswer(
  deps: TurnDeps,
  scope: TurnScope,
  task: ClaimedTask,
  route: ModelRoute,
  context: TaskContext,
  result: TurnResult,
  facts: readonly OperationFact[],
  tracePrefix: string,
): Promise<JudgeReading> {
  const traceId = `${tracePrefix}:judge`;
  try {
    const answer = await route.gateway.call({
      request: {
        model: route.model,
        requestId: traceId,
        sensitivity: route.maxSensitivity,
        messages: judgeMessages({
          goal: context.task.goal,
          completion_criteria: context.task.completion_criteria,
          operations: facts,
          answer: result.finalText,
          runtime: {
            task_id: task.taskId,
            region_names: context.regions.map((region) => region.display_name),
          },
        }),
        maxOutputTokens: 300,
        timeoutMs: deps.limits.stepTimeoutMs,
        temperature: 0,
      },
      budget: { remainingMinor: await deps.store.remainingBudget(scope), spentMinor: 0 },
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    await deps.store.recordModelCall({
      scope,
      attemptId: task.attemptId,
      traceId,
      providerSlug: route.providerSlug,
      model: route.model,
      usage: answer.usage,
      costMinor: answer.costMinor,
      errorCode: null,
    });
    return {
      ...parseJudgeVerdicts(answer.content),
      reason: judgeReason(answer.content),
      reply: answer.content.slice(0, 300),
    };
  } catch (err) {
    deps.log?.(`agent runtime: judge for task ${task.taskId} could not run: ${describe(err)}`);
    try {
      await deps.store.recordModelCall({
        scope,
        attemptId: task.attemptId,
        traceId,
        providerSlug: route.providerSlug,
        model: route.model,
        usage: { inputTokens: 0, outputTokens: 0 },
        costMinor: null,
        errorCode: errorCode(err),
      });
    } catch (ledgerErr) {
      deps.log?.(`agent runtime: could not record the judge usage: ${describe(ledgerErr)}`);
    }
    return { grounded: null, criteria: null, reason: null, reply: `error:${errorCode(err)}` };
  }
}

/**
 * One judge check, with the verdict and the judge's own sentence on record.
 *
 * `actual` says what the judge answered — `fail: <reason>` is what an operator reads when a task
 * did not pass, and it has to explain itself without anything being rerun.
 */
function judgeCheck(
  name: 'answer_grounded' | 'criteria_met',
  verdict: 'pass' | 'fail' | null,
  reading: JudgeReading,
  tracePrefix: string,
): VerificationCheck {
  const actual =
    verdict === 'pass'
      ? 'pass'
      : verdict === 'fail'
        ? `fail${reading.reason === null ? `: ${reading.reply}` : `: ${reading.reason}`}`
        : `error:unparseable — ${reading.reply}`;
  return {
    name,
    expected: 'pass',
    actual,
    passed: verdict === 'pass',
    evidenceRef: `judge:${tracePrefix}`,
  };
}

/** Verify a completed turn and finish the task with the verdict. */
async function concludeTask(
  deps: TurnDeps,
  task: ClaimedTask,
  scope: TurnScope,
  context: TaskContext,
  result: TurnResult,
  tracePrefix: string,
): Promise<TurnOutcome> {
  const base = { kind: 'task' as const, steps: result.steps, toolCalls: result.toolCalls.length };
  const route = context.route;

  if (result.status === 'completed') {
    await deps.store.beginVerification(task);
    const operations = await deps.store.operationsOf(task);
    const facts: readonly OperationFact[] = operations;
    const expectsToolUse = context.task.allowed_capabilities.length > 0;
    const observedAt = new Date((deps.nowMs ?? Date.now)()).toISOString();
    const answerRef = `agent_message:${tracePrefix}`;

    const { checks, evidence } = buildTurnChecks({
      result,
      operations: facts,
      expectsToolUse,
      observedAt,
      answerRef,
    });
    const judged = deps.judge
      ? await judgeAnswer(deps, scope, task, route, context, result, facts, tracePrefix)
      : null;
    const allChecks =
      judged === null
        ? checks
        : [
            ...checks,
            judgeCheck('answer_grounded', judged.grounded, judged, tracePrefix),
            judgeCheck('criteria_met', judged.criteria, judged, tracePrefix),
          ];

    const verification = await deps.store.recordVerification({
      task,
      executorPrincipal: `agent:${task.agentInstanceId}`,
      requiredGrade: requiredGradeFor(facts),
      evidence,
      checks: allChecks,
    });

    if (verification.conclusion === 'passed') {
      await deps.store.finishTask({
        task,
        status: 'succeeded',
        verdict: 'verified',
        result: {
          summary: result.finalText,
          steps: result.steps,
          tool_calls: result.toolCalls.length,
          verification_id: verification.verificationId,
          judge:
            judged === null
              ? null
              : { grounded: judged.grounded, criteria: judged.criteria, reason: judged.reason },
        },
      });
      await deps.store.postAssistant({
        scope,
        text: result.finalText,
        providerSlug: route.providerSlug,
        model: route.model,
        tracePrefix,
      });
      return { ...base, status: 'succeeded', error: null };
    }

    await deps.store.finishTask({
      task,
      status: 'failed',
      verdict: 'failed_verification',
      result: {
        summary: result.finalText,
        verification_id: verification.verificationId,
        reasons: verification.failureReason,
        judge:
          judged === null
            ? null
            : { grounded: judged.grounded, criteria: judged.criteria, reason: judged.reason },
      },
    });
    await deps.store.postAssistant({
      scope,
      text:
        languageOf(context.task.goal) === 'zh'
          ? `任务没有通过校验，没有标记为完成。\n回答：${result.finalText}\n原因：${verification.failureReason ?? 'unknown'}`
          : `The task did not pass verification and was not marked complete.\nAnswer: ${result.finalText}\nReason: ${verification.failureReason ?? 'unknown'}`,
      providerSlug: route.providerSlug,
      model: route.model,
      tracePrefix,
    });
    return { ...base, status: 'failed_verification', error: verification.failureReason };
  }

  if (result.status === 'failed') {
    await deps.store.finishTask({
      task,
      status: 'failed',
      verdict: 'abandoned',
      result: { error: result.error, steps: result.steps },
    });
    await deps.store.postAssistant({
      scope,
      text: conversationNotice(result, languageOf(context.task.goal)),
      providerSlug: route.providerSlug,
      model: route.model,
      tracePrefix,
    });
    return {
      ...base,
      status: 'task_failed',
      error: `${result.error?.code}: ${result.error?.message}`,
    };
  }

  // step_limit, or stopped by the user, a pause or a cancel request.
  const cancel = result.status === 'stopped' && result.stopReason === 'cancel_requested';
  const detail =
    result.status === 'step_limit'
      ? `the turn reached the step limit (${result.steps}) before answering`
      : `stopped: ${result.stopReason ?? 'unknown'}`;
  await deps.store.parkTask({ task, detail, cancel });
  if (!cancel && result.status === 'step_limit') {
    await deps.store.postAssistant({
      scope,
      text: conversationNotice(result, languageOf(context.task.goal)),
      providerSlug: route.providerSlug,
      model: route.model,
      tracePrefix,
    });
  }
  return { ...base, status: cancel ? 'cancelled' : 'blocked', error: detail };
}

export async function runTaskTurn(deps: TurnDeps, task: ClaimedTask): Promise<TurnOutcome> {
  const scope: TurnScope = {
    tenantId: task.tenantId,
    agentInstanceId: task.agentInstanceId,
    taskId: task.taskId,
  };
  const tracePrefix = `task:${task.taskId}:${task.attemptId}`;

  try {
    const context = await deps.store.loadTask(task);
    const guidance = roleGuidance(context.role.role, { forTask: true });
    const toolkit = createToolkit({
      tenantId: task.tenantId,
      agentInstanceId: task.agentInstanceId,
      taskId: task.taskId,
      attemptId: task.attemptId,
      tracePrefix,
      regions: context.regions,
      executors: await deps.executors(task.tenantId, task.agentInstanceId),
      ports: deps.ports,
      actions: deps.store.toolkitActions({ ...scope, attemptId: task.attemptId }),
    });

    const result = await drive(
      deps,
      scope,
      task.attemptId,
      tracePrefix,
      context.route,
      toolkit,
      (): AssembleInput => {
        const where = toolkit.region();
        return {
          role: {
            role: context.role.role,
            definition_version: context.role.definition_version,
            persona: guidance.persona,
            output_requirements: guidance.output_requirements,
          },
          task: {
            task_id: task.taskId,
            title: context.task.title,
            goal: context.task.goal,
            completion_criteria: context.task.completion_criteria,
            current_step: null,
            attempt_id: task.attemptId,
          },
          // Named only once the agent is inside it: the prompt must not describe a region the
          // agent has not entered.
          ...(where === null
            ? {}
            : { region: { region_id: where.id, display_name: where.display_name, notes: '' } }),
          tools: [],
          notes: regionsYouMayEnterNote(context.regions),
          user_message: { kind: 'new_task', body: 'Carry out the task above now.' },
          history: context.history,
          // What this task and this agent already learned. This is the difference between a
          // world that starts from nothing every time and one that accumulates experience.
          memories: context.memories,
          max_sensitivity: context.route.maxSensitivity,
          // Same derivation as the conversation turn: the engine serving this task sets the size.
          ...contextLimitsFor(context.route),
        };
      },
    );
    if (deps.signal?.aborted === true) {
      // Stopping the process is not a verdict on the work: park the task for the next start.
      await deps.store.parkTask({
        task,
        detail: 'interrupted: the process is stopping',
        cancel: false,
      });
      return {
        kind: 'task',
        status: 'blocked',
        steps: result.steps,
        toolCalls: result.toolCalls.length,
        error: 'interrupted: the process is stopping',
      };
    }
    return await concludeTask(deps, task, scope, context, result, tracePrefix);
  } catch (err) {
    const interrupted = deps.signal?.aborted === true;
    if (!interrupted)
      deps.log?.(`agent runtime: task turn ${task.taskId} errored: ${describe(err)}`);
    // The task was claimed, so it is running with nobody running it. Park it rather than leave
    // it that way; a parked task can be resumed, a silently running one cannot even be seen.
    try {
      await deps.store.parkTask({
        task,
        detail: interrupted ? 'interrupted: the process is stopping' : describe(err),
        cancel: false,
      });
    } catch (parkErr) {
      deps.log?.(`agent runtime: could not park task ${task.taskId}: ${describe(parkErr)}`);
    }
    return {
      kind: 'task',
      status: interrupted ? 'blocked' : 'error',
      steps: 0,
      toolCalls: 0,
      error: interrupted ? 'interrupted: the process is stopping' : describe(err),
    };
  }
}
