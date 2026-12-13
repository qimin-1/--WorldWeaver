import { describe, expect, it } from 'vitest';

import { canTransition, transitionPath, type AgentStatus } from './definition.js';
import {
  BASE_TOOL_CREATE_TASK,
  BASE_TOOL_ENTER_REGION,
  BASE_TOOL_LEAVE_REGION,
  BASE_TOOL_LIST_TASKS,
  BASE_TOOL_NAMES,
  conversationNote,
  regionsYouMayEnterNote,
  roleGuidance,
} from './guidance.js';

describe('roleGuidance', () => {
  it('gives every catalogue role a persona and the shared answer rules', () => {
    const roles = [
      'general_manager',
      'region_manager',
      'worker',
      'npc',
      'observer',
      'verifier',
      'archivist',
      'region_creator',
      'optimizer',
    ];
    for (const role of roles) {
      const guidance = roleGuidance(role);
      expect(guidance.persona.length, role).toBeGreaterThan(20);
      expect(guidance.persona).not.toContain('You act as:');
      expect(guidance.output_requirements).toContain('tool result');
      expect(guidance.output_requirements).toContain('transport envelope');
    }
  });

  it('asks a task answer to account for every completion criterion, and a chat answer not to', () => {
    expect(roleGuidance('worker', { forTask: true }).output_requirements).toContain(
      'completion criterion',
    );
    expect(roleGuidance('worker').output_requirements).not.toContain('completion criterion');
  });

  it('falls back to the answer rules for a role it does not know', () => {
    expect(roleGuidance('something-new').persona).toBe('You act as: something-new.');
  });
});

describe('base tool schemas', () => {
  it('names four distinct tools whose parameters are objects', () => {
    expect(new Set(BASE_TOOL_NAMES).size).toBe(4);
    for (const tool of [
      BASE_TOOL_ENTER_REGION,
      BASE_TOOL_LEAVE_REGION,
      BASE_TOOL_CREATE_TASK,
      BASE_TOOL_LIST_TASKS,
    ]) {
      expect(tool.parameters['type']).toBe('object');
      expect(tool.description.length).toBeGreaterThan(20);
    }
    expect(BASE_TOOL_ENTER_REGION.parameters['required']).toEqual(['region_id']);
    expect(BASE_TOOL_CREATE_TASK.parameters['required']).toEqual([
      'title',
      'goal',
      'region_id',
      'capabilities',
      'completion_criteria',
    ]);
    expect(JSON.stringify(BASE_TOOL_CREATE_TASK)).toContain('do not forbid');
  });
});

describe('notes', () => {
  const regions = [
    { id: 'region-prod', display_name: '服务机房', state: 'active' },
    { id: 'region-lab', display_name: '实验室', state: 'paused' },
  ];

  it('lists the region ids a task may enter and says the agent starts outside', () => {
    const note = regionsYouMayEnterNote(regions);
    expect(note).toContain('## Regions you may enter');
    expect(note).toContain('- 服务机房 (region-prod), active');
    expect(note).toContain('- 实验室 (region-lab), paused');
    expect(note).toContain('outside every region until you call enter_region');
  });

  it('tells a conversation agent it holds no tools and what a task may consist of', () => {
    const note = conversationNote({
      regions,
      capabilities: [
        { name: 'server.metrics.read.v1', description: 'Read server resource metrics' },
      ],
    });
    expect(note).toContain('you have no region tools');
    expect(note).toContain('create_task');
    expect(note).toContain('- server.metrics.read.v1: Read server resource metrics');
    expect(note).not.toContain('enter_region');
  });

  it('names what each region provides, so a task is filed where its tools are', () => {
    const note = conversationNote({
      regions: [{ ...regions[0]!, provides: ['server.metrics.read.v1'] }, regions[1]!],
      capabilities: [
        { name: 'server.metrics.read.v1', description: 'Read server resource metrics' },
      ],
    });
    expect(note).toContain('- 服务机房 (region-prod), active — provides server.metrics.read.v1');
    expect(note).toContain('- 实验室 (region-lab), paused\n');
    expect(note).toContain('in a region that provides the capabilities it needs');
  });
});

describe('transitionPath', () => {
  const walk = (from: AgentStatus, to: AgentStatus): readonly AgentStatus[] =>
    transitionPath(from, to);

  it('returns the statuses between, excluding the start and including the destination', () => {
    expect(walk('queued', 'reasoning')).toEqual(['reasoning']);
    // Two hops: reasoning cannot go to executing directly.
    expect(walk('reasoning', 'executing')).toEqual(['waiting_tool', 'executing']);
    expect(walk('executing', 'idle')).toEqual(['reasoning', 'idle']);
    expect(walk('idle', 'verifying')).toEqual(['queued', 'reasoning', 'verifying']);
  });

  it('is empty for the same status and for a destination with no route', () => {
    expect(walk('idle', 'idle')).toEqual([]);
    expect(walk('terminated', 'idle')).toEqual([]);
    expect(walk('archived', 'reasoning')).toEqual([]);
  });

  it('only ever steps along edges the state machine allows', () => {
    for (const from of [
      'idle',
      'queued',
      'reasoning',
      'waiting_tool',
      'executing',
      'verifying',
      'paused',
      'blocked',
    ] as const) {
      for (const to of [
        'idle',
        'queued',
        'reasoning',
        'waiting_tool',
        'executing',
        'verifying',
        'blocked',
        'failed',
      ] as const) {
        let at: AgentStatus = from;
        for (const step of walk(from, to)) {
          expect(canTransition(at, step), `${at} → ${step}`).toBe(true);
          at = step;
        }
        expect(at, `${from} → ${to}`).toBe(to);
      }
    }
  });
});
