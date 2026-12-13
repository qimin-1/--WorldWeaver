/**
 * Verification of a finished turn (WH-SPEC-001 §13, §4.4, §37.6).
 *
 * "The agent says it is done" is not evidence. What can be checked without believing anyone is
 * checked here, against records the agent did not write:
 *
 *  - the answer exists and was not cut off;
 *  - the task allowed capabilities, so at least one tool call succeeded — an answer with no tool
 *    call behind it is a guess;
 *  - the gateway's own operation rows agree with what the turn claims: every successful call
 *    has a succeeded operation on record.
 *
 * Those are deterministic. On top of them an independent model call (`judgeAnswer` in `turn.ts`)
 * reads the tool output and the answer and says whether the answer is grounded in that output.
 * The judge is a reader, not a participant: it gets the tool output and the answer, never the
 * conversation, and it runs under a principal that is not the executor (§13.3).
 */

import type { ChatMessage } from '@world-harness/models';
import type { TurnResult } from '@world-harness/agents';
import {
  EVIDENCE_RANK,
  type Evidence,
  type EvidenceGrade,
  type VerificationCheck,
} from '@world-harness/verification';

/** One tool operation as the gateway recorded it. */
export interface OperationFact {
  readonly operation_id: string;
  readonly capability: string;
  readonly risk: string;
  readonly status: string;
  readonly output: unknown;
}

export interface TurnChecksInput {
  readonly result: TurnResult;
  readonly operations: readonly OperationFact[];
  /** True when the task allows capabilities, so an answer must rest on a tool call. */
  readonly expectsToolUse: boolean;
  readonly observedAt: string;
  readonly answerRef: string;
}

export function buildTurnChecks(input: TurnChecksInput): {
  readonly checks: readonly VerificationCheck[];
  readonly evidence: readonly Evidence[];
} {
  const { result, operations } = input;
  const checks: VerificationCheck[] = [];
  const evidence: Evidence[] = [];

  const empty = result.finalText.trim().length === 0;
  const answerState = empty
    ? 'empty'
    : result.truncated
      ? 'cut off by the output limit'
      : 'present and complete';
  checks.push({
    name: 'answer_present',
    expected: 'present and complete',
    actual: answerState,
    passed: !empty && !result.truncated,
    evidenceRef: input.answerRef,
  });
  // The answer itself is the agent's own account of its work: E0, never more (§13.2).
  evidence.push({
    grade: 'E0',
    source: 'agent:self-report',
    ref: input.answerRef,
    observedAt: input.observedAt,
  });

  // Only capability calls go through the gateway; the centre's own tools (entering a region)
  // leave no operation. A call that was refused and later made correctly is not held against
  // the turn: what matters is what succeeded in the end.
  const capabilityCalls = result.toolCalls.filter((call) => call.capability !== null);
  const succeededCalls = capabilityCalls.filter((call) => call.ok).length;
  const succeededOperations = operations.filter((operation) => operation.status === 'succeeded');
  const failedOperations = operations.filter((operation) => operation.status === 'failed').length;
  const unsettledOperations = operations.length - succeededOperations.length - failedOperations;

  if (input.expectsToolUse) {
    checks.push({
      name: 'tool_used',
      expected: 'at least one successful capability call',
      actual: `${succeededCalls} of ${capabilityCalls.length} capability calls succeeded`,
      passed: succeededCalls >= 1,
      evidenceRef: input.answerRef,
    });
  }
  // The turn's own account against the gateway's rows: they must agree exactly.
  const onRecord =
    succeededOperations.length === succeededCalls &&
    (input.expectsToolUse ? succeededCalls >= 1 : capabilityCalls.length === 0);
  checks.push({
    name: 'operations_on_record',
    expected: input.expectsToolUse
      ? 'one succeeded operation on record for every successful capability call, at least one'
      : 'no capability call and no operation',
    actual: `${succeededOperations.length} succeeded, ${failedOperations} failed, ${unsettledOperations} unsettled on record; ${succeededCalls} of ${capabilityCalls.length} capability calls succeeded in the turn`,
    passed: onRecord,
    evidenceRef: 'tool_operations',
  });
  for (const operation of succeededOperations) {
    // A provider receipt: the gateway saw the capability return, which is E1 and no more (§13.2).
    evidence.push({
      grade: 'E1',
      source: 'tool-gateway:operation',
      ref: `tool_operation:${operation.operation_id}`,
      observedAt: input.observedAt,
    });
  }

  return { checks, evidence };
}

const GRADE_REQUIRED_BY_RISK: Readonly<Record<string, EvidenceGrade>> = {
  R0: 'E0',
  R1: 'E1',
  R2: 'E2',
  R3: 'E2',
  R4: 'E2',
};

/**
 * The strongest evidence grade the capabilities actually called require (§13.2).
 *
 * An unknown risk is treated as the strictest grade this path can supply evidence for: a
 * capability whose risk nobody stated is not one to be lenient about.
 */
export function requiredGradeFor(operations: readonly OperationFact[]): EvidenceGrade {
  let required: EvidenceGrade = 'E1';
  for (const operation of operations) {
    const grade = GRADE_REQUIRED_BY_RISK[operation.risk] ?? 'E2';
    if (EVIDENCE_RANK[grade] > EVIDENCE_RANK[required]) required = grade;
  }
  return required;
}

// ---------------------------------------------------------------------------
// The independent judge
// ---------------------------------------------------------------------------

/** Tool output is capped so a large payload cannot crowd the instructions out of the request. */
const MAX_TOOL_OUTPUT_CHARACTERS = 12_000;

export const JUDGE_SYSTEM_PROMPT = [
  'You are an independent verifier. You did not do the work you are judging.',
  'You are given the goal of a task, its completion criteria, the raw output of every tool call that was made, the run context, and the answer an agent gave.',
  'Judge two separate things and report both.',
  '"grounded": does the answer state as fact only what the tool output or the run context shows? A data value — a number, name, status or count — that appears nowhere in the tool output makes it "fail". The tool call envelope (its ok flag, status, operation id and capability name) and the region or task id are runtime metadata supplied by the system, not data claims; citing them does not make the answer ungrounded. Saying that a metric is missing is not a grounding failure.',
  '"criteria": are the completion criteria met by the work as a whole? A criterion that asks for something to be reported must be stated in the answer; a criterion about the system must be supported by the tool output. A criterion the output and the answer together do not support is "fail", even when the answer says so honestly. A criterion that only restricts how the answer is worded (for example "only these fields" or "do not mention ok, output, an operation id or the region") is satisfied when all requested data is reported and the answer introduces no data values outside the tool output; naming the capability or the run context does not violate it.',
  'Reply with exactly one JSON object and nothing else: {"grounded":"pass","criteria":"fail","reason":"<one sentence naming the criterion>"}.',
].join('\n');

export function judgeMessages(input: {
  readonly goal: string;
  readonly completion_criteria: readonly string[];
  readonly operations: readonly OperationFact[];
  readonly answer: string;
  readonly runtime?: {
    readonly task_id: string;
    readonly region_names: readonly string[];
  };
}): readonly ChatMessage[] {
  const toolOutput = input.operations.map((operation) => ({
    ok: operation.status === 'succeeded',
    operation_id: operation.operation_id,
    capability: operation.capability,
    status: operation.status,
    output: operation.output,
  }));
  const rendered = JSON.stringify(toolOutput);
  return [
    { role: 'system', content: JUDGE_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        `Goal: ${input.goal}`,
        'Completion criteria:',
        ...input.completion_criteria.map((criterion) => `- ${criterion}`),
        'Run context (supplied by the system, not a data claim):',
        `Task id: ${input.runtime?.task_id ?? 'unknown'}`,
        `Regions the task may run in: ${(input.runtime?.region_names ?? []).join(', ') || 'unknown'}`,
        `Tool output (${rendered.length > MAX_TOOL_OUTPUT_CHARACTERS ? 'truncated' : 'complete'}):`,
        rendered.slice(0, MAX_TOOL_OUTPUT_CHARACTERS),
        'Answer:',
        input.answer,
      ].join('\n'),
    },
  ];
}

const KEYED_VERDICT = /"verdict"\s*:\s*"(pass|fail)"/i;
const KEYED_GROUNDED = /"grounded"\s*:\s*"(pass|fail)"/i;
const KEYED_CRITERIA = /"criteria"\s*:\s*"(pass|fail)"/i;
const KEYED_REASON = /"reason"\s*:\s*"([^"]{0,300})"/i;
const BARE_VERDICT = /\b(pass|fail)\b/i;

/**
 * Read the judge's verdict.
 *
 * The provider in use does not reliably honour a JSON response format, so the verdict is read
 * leniently — a `"verdict"` key with `pass` or `fail`, else the first of those two words — and
 * anything that cannot be read is `null`, which the caller records as a failed check rather than
 * guessing.
 */
export function parseJudgeVerdict(content: string): 'pass' | 'fail' | null {
  const keyed = content.match(KEYED_VERDICT);
  if (keyed !== null) return keyed[1]!.toLowerCase() as 'pass' | 'fail';
  const bare = content.match(BARE_VERDICT);
  return bare === null ? null : (bare[1]!.toLowerCase() as 'pass' | 'fail');
}

export interface JudgeVerdicts {
  readonly grounded: 'pass' | 'fail' | null;
  readonly criteria: 'pass' | 'fail' | null;
}

/**
 * Read the judge's two verdicts.
 *
 * Two questions, two answers: whether the answer is grounded in the tool output, and whether the
 * completion criteria are met. Keeping them apart matters because an honest answer that reports a
 * missing metric is grounded and still does not meet a criterion that asked for the number;
 * collapsing the two made a correct answer look like a lie.
 *
 * A judge answering the older single-question form (`{"verdict":"pass"}`) has that verdict applied
 * to both. A field the reply does not answer is `null` — recorded as a failed check, not guessed.
 */
export function parseJudgeVerdicts(content: string): JudgeVerdicts {
  const grounded = content.match(KEYED_GROUNDED)?.[1]?.toLowerCase() as 'pass' | 'fail' | undefined;
  const criteria = content.match(KEYED_CRITERIA)?.[1]?.toLowerCase() as 'pass' | 'fail' | undefined;
  const single = parseJudgeVerdict(content);
  const twoQuestions = grounded !== undefined || criteria !== undefined;
  return {
    grounded: grounded ?? (twoQuestions ? null : single),
    criteria: criteria ?? (twoQuestions ? null : single),
  };
}

/** The judge's own sentence about what it found, for the record. */
export function judgeReason(content: string): string | null {
  return content.match(KEYED_REASON)?.[1] ?? null;
}
