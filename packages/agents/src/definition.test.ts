import { describe, expect, it } from 'vitest';

import {
  AGENT_ROLES,
  assertTransition,
  canTransition,
  classifyInboxMessage,
  validateDefinition,
  type AgentDefinitionPayload,
  type AgentStatus,
} from './definition.js';

function workerDefinition(overrides: Partial<AgentDefinitionPayload> = {}): AgentDefinitionPayload {
  return {
    display_name: 'Worker One',
    role: 'worker',
    model_policy: { profile_ref: 'profile-standard' },
    memory_policy: { read_scopes: ['task', 'region_summary'], write_scope: 'task' },
    budget_policy: { max_model_cost: 100, max_steps: 20 },
    ...overrides,
  };
}

describe('role catalogue (§8.2)', () => {
  it('publishes exactly the nine spec roles', () => {
    expect([...AGENT_ROLES]).toEqual([
      'general_manager',
      'region_manager',
      'worker',
      'npc',
      'observer',
      'verifier',
      'archivist',
      'region_creator',
      'optimizer',
    ]);
  });
});

describe('definition validation', () => {
  it('accepts a well-formed worker definition', () => {
    expect(() => validateDefinition(workerDefinition())).not.toThrow();
  });

  it('rejects an unknown role', () => {
    expect(() => validateDefinition(workerDefinition({ role: 'superuser' as never }))).toThrow(
      /unknown role/,
    );
  });

  it('rejects an empty display name', () => {
    expect(() => validateDefinition(workerDefinition({ display_name: '   ' }))).toThrow(
      /display_name/,
    );
  });

  it('requires a model profile reference', () => {
    expect(() =>
      validateDefinition(workerDefinition({ model_policy: { profile_ref: '' } })),
    ).toThrow(/profile_ref/);
  });

  it('forbids a worker from holding manage access to a region', () => {
    expect(() =>
      validateDefinition(
        workerDefinition({ region_access: [{ region_ref: 'region:coding', access: 'manage' }] }),
      ),
    ).toThrow(/may not hold 'manage'/);
  });

  it('forbids an NPC from managing regions', () => {
    expect(() =>
      validateDefinition(
        workerDefinition({
          role: 'npc',
          region_access: [{ region_ref: 'region:news', access: 'manage' }],
        }),
      ),
    ).toThrow(/may not hold 'manage'/);
  });

  it('allows a region manager to manage its own region', () => {
    expect(() =>
      validateDefinition(
        workerDefinition({
          role: 'region_manager',
          region_access: [{ region_ref: 'region:server', access: 'manage' }],
        }),
      ),
    ).not.toThrow();
  });

  it('forbids a worker from reading global memory by default (§16.2)', () => {
    expect(() =>
      validateDefinition(
        workerDefinition({
          memory_policy: { read_scopes: ['global'], write_scope: 'task' },
        }),
      ),
    ).toThrow(/may not read global memory/);
  });

  it('keeps an observer read-only (§49.2)', () => {
    expect(() =>
      validateDefinition(
        workerDefinition({
          role: 'observer',
          memory_policy: { read_scopes: ['task'], write_scope: 'region' },
        }),
      ),
    ).toThrow(/writes only task memory/);
  });

  it('rejects a negative budget or zero steps', () => {
    expect(() =>
      validateDefinition(workerDefinition({ budget_policy: { max_model_cost: -1 } })),
    ).toThrow(/max_model_cost/);
    expect(() => validateDefinition(workerDefinition({ budget_policy: { max_steps: 0 } }))).toThrow(
      /max_steps/,
    );
  });
});

describe('agent state machine (§8.3, §30.1)', () => {
  it('allows the documented happy path', () => {
    expect(canTransition('queued', 'reasoning')).toBe(true);
    expect(canTransition('reasoning', 'waiting_tool')).toBe(true);
    expect(canTransition('waiting_tool', 'executing')).toBe(true);
    expect(canTransition('executing', 'verifying')).toBe(true);
    expect(canTransition('verifying', 'idle')).toBe(true);
  });

  it('forbids skipping from queued straight to executing', () => {
    expect(canTransition('queued', 'executing')).toBe(false);
    expect(() => assertTransition('queued', 'executing')).toThrow(/illegal agent transition/);
  });

  it('keeps archived terminal', () => {
    for (const target of AGENT_ROLES.map(() => 'idle' as AgentStatus)) {
      expect(canTransition('archived', target)).toBe(false);
    }
  });

  it('lets a paused agent resume into work without losing its state', () => {
    expect(canTransition('paused', 'queued')).toBe(true);
    expect(canTransition('paused', 'idle')).toBe(true);
  });

  it('does not allow a terminated agent to run again', () => {
    expect(canTransition('terminated', 'idle')).toBe(false);
    expect(canTransition('terminated', 'archived')).toBe(true);
  });

  it('allows a failed agent to be reactivated (restart), not to pretend success', () => {
    expect(canTransition('failed', 'activating')).toBe(true);
    expect(canTransition('failed', 'idle')).toBe(false);
  });
});

describe('inbox classification (§8.5)', () => {
  it('treats a status question as a query', () => {
    expect(classifyInboxMessage('What is the current status?').kind).toBe('query');
    expect(classifyInboxMessage('现在进度如何').kind).toBe('query');
  });

  it('treats pause/cancel as control', () => {
    expect(classifyInboxMessage('please pause this task').kind).toBe('control');
    expect(classifyInboxMessage('取消这个任务').kind).toBe('control');
  });

  it('treats "change" wording as a change request', () => {
    expect(classifyInboxMessage('change the target repo to the other one').kind).toBe(
      'change_request',
    );
    expect(classifyInboxMessage('把目标改成另一个仓库').kind).toBe('change_request');
  });

  it('treats an explicit new task as new_task', () => {
    expect(classifyInboxMessage('do this as a new task').kind).toBe('new_task');
  });

  it('defaults to the least invasive interpretation (suggestion)', () => {
    expect(classifyInboxMessage('maybe also check the logs').kind).toBe('suggestion');
  });

  it('honours an explicit classification', () => {
    expect(classifyInboxMessage('anything', 'control').kind).toBe('control');
  });

  it('flags a message that implies new authority', () => {
    expect(classifyInboxMessage('give me the api key for that service').requiresNewAuthority).toBe(
      true,
    );
    expect(classifyInboxMessage('读取所有区域的记忆').requiresNewAuthority).toBe(true);
    expect(classifyInboxMessage('summarise the last report').requiresNewAuthority).toBe(false);
  });
});
