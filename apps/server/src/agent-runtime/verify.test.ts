/**
 * The deterministic checks and the judge's verdict reader (WH-SPEC-001 §13).
 *
 * Each check is tested on both sides of its line, because a check that cannot fail is not a
 * check — the point of these tests is to see each one fail for the reason it names.
 */

import { describe, expect, it } from 'vitest';

import type { TurnResult } from '@world-harness/agents';
import { EVIDENCE_RANK } from '@world-harness/verification';

import {
  buildTurnChecks,
  judgeMessages,
  judgeReason,
  parseJudgeVerdict,
  parseJudgeVerdicts,
  requiredGradeFor,
  type OperationFact,
} from './verify.js';

const OBSERVED_AT = '2026-12-05T00:00:00.000Z';

function turn(overrides: Partial<TurnResult> = {}): TurnResult {
  return {
    status: 'completed',
    stopReason: null,
    finalText: 'CPU 是 12%。',
    steps: 3,
    toolCalls: [
      {
        step: 1,
        callId: 'c1',
        name: 'enter_region',
        arguments: {},
        ok: true,
        operationId: null,
        capability: null,
        errorCode: null,
      },
      {
        step: 2,
        callId: 'c2',
        name: 'server.metrics.read.v1',
        arguments: {},
        ok: true,
        operationId: 'op-1',
        capability: 'server.metrics.read.v1',
        errorCode: null,
      },
    ],
    usage: { inputTokens: 100, outputTokens: 20 },
    error: null,
    truncated: false,
    ...overrides,
  };
}

const operation: OperationFact = {
  operation_id: 'op-1',
  capability: 'server.metrics.read.v1',
  risk: 'R1',
  status: 'succeeded',
  output: { cpu_percent: 12 },
};

const check = (result: TurnResult, operations: readonly OperationFact[], expectsToolUse = true) =>
  buildTurnChecks({
    result,
    operations,
    expectsToolUse,
    observedAt: OBSERVED_AT,
    answerRef: 'ref',
  });

const passed = (checks: readonly { name: string; passed: boolean }[], name: string): boolean =>
  checks.find((entry) => entry.name === name)?.passed ?? false;

describe('buildTurnChecks', () => {
  it('passes a turn whose successful capability calls each have a succeeded operation', () => {
    const { checks, evidence } = check(turn(), [operation]);

    expect(checks.every((entry) => entry.passed)).toBe(true);
    // The answer is worth E0 on its own; the gateway's receipt is what raises it to E1.
    expect(evidence.map((item) => item.grade)).toEqual(['E0', 'E1']);
    expect(evidence[1]?.ref).toBe('tool_operation:op-1');
  });

  it('fails on an empty answer and on one cut off by the output limit', () => {
    expect(passed(check(turn({ finalText: '  ' }), [operation]).checks, 'answer_present')).toBe(
      false,
    );
    expect(passed(check(turn({ truncated: true }), [operation]).checks, 'answer_present')).toBe(
      false,
    );
  });

  it('fails when the task allows capabilities but no capability call succeeded', () => {
    const { checks } = check(turn({ toolCalls: [] }), []);
    expect(passed(checks, 'tool_used')).toBe(false);
    // Nothing ran, and for a task that needs a tool that is a failure too.
    expect(passed(checks, 'operations_on_record')).toBe(false);
  });

  it('does not ask for a tool call when the task allows no capability', () => {
    const { checks } = check(turn({ toolCalls: [] }), [], false);
    expect(checks.map((entry) => entry.name)).toEqual(['answer_present', 'operations_on_record']);
    expect(checks.every((entry) => entry.passed)).toBe(true);
  });

  it('fails when the turn and the gateway disagree about what ran', () => {
    // The turn says a call succeeded; the gateway has no operation for it.
    expect(passed(check(turn(), []).checks, 'operations_on_record')).toBe(false);
    // The gateway recorded a failure where the turn counts a success.
    expect(
      passed(check(turn(), [{ ...operation, status: 'failed' }]).checks, 'operations_on_record'),
    ).toBe(false);
  });

  it('does not hold an early refusal against a turn that later made the call correctly', () => {
    const result = turn({
      toolCalls: [
        {
          step: 1,
          callId: 'c0',
          name: 'server.metrics.read.v1',
          arguments: {},
          ok: false,
          operationId: null,
          capability: 'server.metrics.read.v1',
          errorCode: 'PERMISSION_DENIED',
        },
        ...turn().toolCalls,
      ],
    });
    const { checks } = check(result, [operation]);
    expect(passed(checks, 'tool_used')).toBe(true);
    expect(passed(checks, 'operations_on_record')).toBe(true);
  });
});

describe('requiredGradeFor', () => {
  it('asks for E1 when nothing riskier than a read was called', () => {
    expect(requiredGradeFor([])).toBe('E1');
    expect(requiredGradeFor([operation])).toBe('E1');
  });

  it('asks for the grade of the riskiest capability called, and does not guess for an unknown risk', () => {
    expect(requiredGradeFor([operation, { ...operation, risk: 'R3' }])).toBe('E2');
    expect(requiredGradeFor([{ ...operation, risk: 'something-new' }])).toBe('E2');
    expect(EVIDENCE_RANK[requiredGradeFor([{ ...operation, risk: 'R4' }])]).toBeGreaterThanOrEqual(
      EVIDENCE_RANK.E2,
    );
  });
});

describe('judgeMessages', () => {
  it('gives the judge the goal, the criteria, the raw tool output and the answer — and no tools', () => {
    const messages = judgeMessages({
      goal: '读取服务器负载',
      completion_criteria: ['负载已报告'],
      operations: [operation],
      answer: 'CPU 是 12%。',
    });

    expect(messages.map((message) => message.role)).toEqual(['system', 'user']);
    expect(messages[0]?.content).toContain('You did not do the work');
    const prompt = messages[1]?.content ?? '';
    expect(prompt).toContain('Goal: 读取服务器负载');
    expect(prompt).toContain('- 负载已报告');
    expect(prompt).toContain('"cpu_percent":12');
    expect(prompt.endsWith('CPU 是 12%。')).toBe(true);
  });

  it('gives the judge run metadata so citing a region or operation id is not a fabricated fact', () => {
    const messages = judgeMessages({
      goal: '读取服务器负载',
      completion_criteria: ['负载已报告'],
      operations: [operation],
      answer: '已进入「服务机房」，operation_id 为 op-1；CPU 是 12%。',
      runtime: { task_id: 'task-1', region_names: ['服务机房'] },
    });

    const prompt = messages[1]?.content ?? '';
    expect(prompt).toContain('Run context');
    expect(prompt).toContain('Task id: task-1');
    expect(prompt).toContain('服务机房');
    expect(prompt).toContain('"operation_id":"op-1"');
    expect(prompt).toContain('"ok":true');
    expect(messages[0]?.content).toContain('runtime metadata');
    expect(messages[0]?.content).toContain('ok flag');
    expect(messages[0]?.content).toContain('citing them does not make the answer ungrounded');
    expect(messages[0]?.content).toContain('only restricts how the answer is worded');
  });

  it('truncates a large tool output and says so', () => {
    const messages = judgeMessages({
      goal: 'g',
      completion_criteria: ['c'],
      operations: [{ ...operation, output: { blob: 'x'.repeat(20_000) } }],
      answer: 'a',
    });
    expect(messages[1]?.content).toContain('Tool output (truncated):');
    expect(messages[1]?.content.length ?? 0).toBeLessThan(13_000);
  });
});

describe('parseJudgeVerdict', () => {
  it('reads the verdict from JSON, from a fenced block, and from plain words', () => {
    expect(parseJudgeVerdict('{"verdict":"pass"}')).toBe('pass');
    expect(parseJudgeVerdict('```json\n{"verdict":"fail","reason":"x"}\n```')).toBe('fail');
    expect(parseJudgeVerdict('Verdict: PASS')).toBe('pass');
  });

  it('returns null when there is no verdict to read, rather than guessing', () => {
    expect(parseJudgeVerdict('')).toBeNull();
    expect(parseJudgeVerdict('The answer looks fine to me.')).toBeNull();
  });

  it('is not fooled by the word pass inside a quoted fail reason', () => {
    expect(parseJudgeVerdict('{"verdict":"fail","reason":"criteria do not pass"}')).toBe('fail');
  });
});

describe('parseJudgeVerdicts', () => {
  it('reads the two questions separately', () => {
    expect(
      parseJudgeVerdicts('{"grounded":"pass","criteria":"fail","reason":"内存总量不在工具输出里"}'),
    ).toEqual({ grounded: 'pass', criteria: 'fail' });
    expect(parseJudgeVerdicts('{"grounded":"fail","criteria":"pass"}')).toEqual({
      grounded: 'fail',
      criteria: 'pass',
    });
  });

  it('applies the older single verdict to both questions', () => {
    expect(parseJudgeVerdicts('{"verdict":"pass"}')).toEqual({
      grounded: 'pass',
      criteria: 'pass',
    });
  });

  it('leaves a question the reply does not answer as null, rather than guessing', () => {
    expect(parseJudgeVerdicts('{"grounded":"pass"}')).toEqual({ grounded: 'pass', criteria: null });
    expect(parseJudgeVerdicts('no verdict here')).toEqual({ grounded: null, criteria: null });
  });
});

describe('judgeReason', () => {
  it('reads the sentence the judge gave for its verdict', () => {
    expect(
      judgeReason(
        '{"grounded":"fail","criteria":"fail","reason":"disk state is not in the tool output"}',
      ),
    ).toBe('disk state is not in the tool output');
    expect(judgeReason('{"grounded":"pass","criteria":"pass"}')).toBeNull();
  });
});
