import { describe, expect, it } from 'vitest';

import { assembleContext, DEFAULT_CONTEXT_LIMITS, type AssembleInput } from './context.js';

function baseInput(overrides: Partial<AssembleInput> = {}): AssembleInput {
  return {
    role: {
      role: 'worker',
      definition_version: 3,
      persona: 'You inspect code and report facts.',
      output_requirements: 'Reply with a short structured report.',
    },
    task: {
      task_id: 'task-1',
      title: 'Inspect the repository',
      goal: 'List the top-level packages',
      completion_criteria: ['All packages listed', 'No files modified'],
      current_step: 'reading the tree',
      attempt_id: 'attempt-1',
    },
    region: { region_id: 'region-coding', display_name: 'Coding Workspace', notes: 'Sandboxed.' },
    tools: [
      {
        name: 'code.repository.inspect',
        description: 'Read a repository tree',
        parameters: { type: 'object' },
      },
    ],
    max_sensitivity: 'internal',
    ...overrides,
  };
}

describe('assembleContext (§8.6)', () => {
  it('includes the role, task, region, tools and output requirements', () => {
    const context = assembleContext(baseInput());
    const system = context.messages[0]!;
    expect(system.role).toBe('system');
    expect(system.content).toContain('You are a worker');
    expect(system.content).toContain('Definition version: 3');
    expect(system.content).toContain('Goal: List the top-level packages');
    expect(system.content).toContain('All packages listed');
    expect(system.content).toContain('Coding Workspace');
    expect(system.content).toContain('code.repository.inspect');
    expect(system.content).toContain('Reply with a short structured report.');
  });

  it('records provenance for everything it included (§8.6 audit)', () => {
    const context = assembleContext(
      baseInput({
        memories: [
          {
            memory_id: 'm1',
            version: 2,
            scope: 'region',
            content: 'prefers tabs',
            sensitivity: 'internal',
            relevance: 0.9,
          },
        ],
        observations: [
          {
            observation_id: 'o1',
            subject: 'server-1',
            summary: 'disk 82%',
            sensitivity: 'internal',
            occurred_at: '2026-12-02T00:00:00Z',
            stale: false,
            relevance: 0.8,
          },
        ],
        knowledge: [
          {
            knowledge_id: 'k1',
            version: 4,
            title: 'Repo layout',
            body: 'packages/*',
            relevance: 0.7,
          },
        ],
        artifacts: [
          {
            artifact_id: 'a1',
            media_type: 'text/plain',
            description: 'tree output',
            size_bytes: 120,
          },
        ],
        approvals: [
          {
            approval_id: 'ap1',
            capability: 'server.service.restart',
            risk: 'R3',
            summary: 'restart nginx',
            expires_at: '2026-12-02T00:10:00Z',
          },
        ],
      }),
    );

    expect(context.provenance.definition_version).toBe(3);
    expect(context.provenance.memory_refs).toEqual([{ memory_id: 'm1', version: 2 }]);
    expect(context.provenance.observation_refs).toEqual(['o1']);
    expect(context.provenance.knowledge_refs).toEqual([{ knowledge_id: 'k1', version: 4 }]);
    expect(context.provenance.artifact_refs).toEqual(['a1']);
    expect(context.provenance.approval_refs).toEqual(['ap1']);
  });

  it('drops content above the model clearance BEFORE it reaches the prompt (§51.2)', () => {
    const context = assembleContext(
      baseInput({
        max_sensitivity: 'internal',
        memories: [
          {
            memory_id: 'safe',
            version: 1,
            scope: 'task',
            content: 'normal note',
            sensitivity: 'internal',
            relevance: 0.9,
          },
          {
            memory_id: 'secret',
            version: 1,
            scope: 'user',
            content: 'BANK PASSWORD HINT',
            sensitivity: 'secret',
            relevance: 1,
          },
        ],
      }),
    );
    const text = context.messages.map((m) => m.content).join('\n');
    expect(text).not.toContain('BANK PASSWORD HINT');
    expect(text).toContain('normal note');
    expect(context.provenance.dropped.memories).toBe(1);
  });

  it('marks stale observations so the model is told to verify', () => {
    const context = assembleContext(
      baseInput({
        observations: [
          {
            observation_id: 'o2',
            subject: 'phone',
            summary: 'battery 4%',
            sensitivity: 'internal',
            occurred_at: '2026-12-01T00:00:00Z',
            stale: true,
            relevance: 1,
          },
        ],
      }),
    );
    expect(context.messages[0]!.content).toContain('POSSIBLY STALE');
  });

  it('omits expired memories from the default context (§16.5)', () => {
    const context = assembleContext(
      baseInput({
        memories: [
          {
            memory_id: 'expired',
            version: 1,
            scope: 'region',
            content: 'old fact',
            sensitivity: 'internal',
            relevance: 1,
            expires_at: '2020-01-01T00:00:00Z',
          },
        ],
      }),
    );
    expect(context.messages[0]!.content).not.toContain('old fact');
    expect(context.provenance.memory_refs).toHaveLength(0);
  });

  it('caps memories by relevance, keeping the most relevant', () => {
    const memories = Array.from({ length: 20 }, (_, index) => ({
      memory_id: `m${index}`,
      version: 1,
      scope: 'region',
      content: `note number ${index}`,
      sensitivity: 'internal' as const,
      relevance: index / 20,
    }));
    const context = assembleContext(baseInput({ memories }));
    expect(context.provenance.memory_refs).toHaveLength(DEFAULT_CONTEXT_LIMITS.maxMemories);
    expect(context.provenance.memory_refs[0]!.memory_id).toBe('m19');
  });

  it('includes the classified user message as the last message', () => {
    const context = assembleContext(
      baseInput({ user_message: { kind: 'suggestion', body: 'also check the tests' } }),
    );
    const last = context.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(last.content).toBe('also check the tests');
    expect(context.provenance.included_user_message).toBe(true);
  });

  it('refuses an over-budget context instead of silently truncating', () => {
    expect(() =>
      assembleContext(
        baseInput({
          limits: { maxCharacters: 10 },
        }),
      ),
    ).toThrow(/exceeds the character budget/);
  });

  it('is deterministic: identical inputs produce identical prompts', () => {
    const input = baseInput({
      memories: [
        {
          memory_id: 'a',
          version: 1,
          scope: 'task',
          content: 'x',
          sensitivity: 'internal',
          relevance: 0.5,
        },
        {
          memory_id: 'b',
          version: 1,
          scope: 'task',
          content: 'y',
          sensitivity: 'internal',
          relevance: 0.5,
        },
      ],
    });
    expect(assembleContext(input).messages[0]!.content).toBe(
      assembleContext(input).messages[0]!.content,
    );
  });

  it('inherits sensitivity rather than downgrading it (§51.1)', () => {
    const context = assembleContext(
      baseInput({
        max_sensitivity: 'sensitive',
        memories: [
          {
            memory_id: 'from-sms',
            version: 1,
            scope: 'task',
            content: 'customer asked for a refund',
            sensitivity: 'sensitive',
            relevance: 1,
          },
        ],
      }),
    );
    expect(context.sensitivity).toBe('sensitive');
  });

  it('keeps a task-level sensitivity even with no memory', () => {
    const context = assembleContext(baseInput({ task_sensitivity: 'private' }));
    expect(context.sensitivity).toBe('private');
  });

  it('never emits above the profile clearance', () => {
    const context = assembleContext(
      baseInput({
        max_sensitivity: 'internal',
        task_sensitivity: 'internal',
        observations: [
          {
            observation_id: 'o',
            subject: 'x',
            summary: 'y',
            sensitivity: 'secret',
            occurred_at: '2026-12-02T00:00:00Z',
            stale: false,
            relevance: 1,
          },
        ],
      }),
    );
    expect(context.sensitivity).toBe('internal');
    expect(context.messages[0]!.content).not.toContain('x: y');
  });
});
