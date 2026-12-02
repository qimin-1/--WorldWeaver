/**
 * The idle-cost guarantee (WH-SPEC-001 §8.4; acceptance AG-04).
 *
 * "An idle NPC makes no model calls" is measured, not asserted by inspection: a counting provider
 * records every request that reaches the model layer, and the test drives hours of simulated time.
 * Only a real trigger may start a turn; heartbeats and timers never do.
 */

import { describe, expect, it } from 'vitest';

import type { GenerateRequest, ModelProvider } from '@world-harness/models';
import { FakeProvider, ModelGateway } from '@world-harness/models';

import {
  AGENT_TRIGGERS,
  decidesModelCall,
  runTurnIfWarranted,
  type AgentTrigger,
} from './activity.js';
import { AGENT_STATUSES, type AgentStatus } from './definition.js';

function countingProvider(): { provider: ModelProvider; calls: () => number } {
  const inner = new FakeProvider({ slug: 'counting' });
  let calls = 0;
  const provider: ModelProvider = {
    slug: 'counting',
    listModels: () => inner.listModels(),
    getCapabilities: (model: string) => inner.getCapabilities(model),
    health: () => inner.health(),
    estimateCost: (request) => inner.estimateCost(request),
    costFor: (usage, model) => inner.costFor(usage, model),
    generate: (request, signal) => {
      calls += 1;
      return inner.generate(request, signal);
    },
  };
  return { provider, calls: () => calls };
}

const request: GenerateRequest = {
  model: 'fake-small',
  messages: [{ role: 'user', content: 'hello' }],
  sensitivity: 'internal',
  requestId: 'req-idle',
};

const budget = { remainingMinor: null, spentMinor: 0 };

describe('idle NPCs cost nothing (AG-04)', () => {
  it('never calls a model on heartbeat or timer, in any status', () => {
    for (const status of AGENT_STATUSES) {
      expect(decidesModelCall(status, 'heartbeat'), `${status} heartbeat`).toBe(false);
      expect(decidesModelCall(status, 'timer'), `${status} timer`).toBe(false);
    }
  });

  it('makes zero calls over hundreds of ticks while sleeping', async () => {
    const { provider, calls } = countingProvider();
    const gateway = new ModelGateway({
      routes: [
        {
          provider,
          providerSlug: 'counting',
          model: 'fake-small',
          maxSensitivity: 'secret',
          costRank: 1,
          enabled: true,
        },
      ],
    });

    let outcomeCount = 0;
    for (let tick = 0; tick < 120; tick += 1) {
      const heartbeat = await runTurnIfWarranted(
        { gateway },
        { status: 'sleeping', trigger: 'heartbeat', request, budget },
      );
      expect(heartbeat.called).toBe(false);
      const timer = await runTurnIfWarranted(
        { gateway },
        { status: 'sleeping', trigger: 'timer', request, budget },
      );
      expect(timer.called).toBe(false);
      if (heartbeat.called || timer.called) outcomeCount += 1;
    }

    expect(outcomeCount).toBe(0);
    expect(calls()).toBe(0);
  });

  it('wakes for exactly one user message, then goes quiet again', async () => {
    const { provider, calls } = countingProvider();
    const gateway = new ModelGateway({
      routes: [
        {
          provider,
          providerSlug: 'counting',
          model: 'fake-small',
          maxSensitivity: 'secret',
          costRank: 1,
          enabled: true,
        },
      ],
    });

    const answered = await runTurnIfWarranted(
      { gateway },
      { status: 'sleeping', trigger: 'user_message', request, budget },
    );
    expect(answered.called).toBe(true);
    expect(calls()).toBe(1);

    for (let tick = 0; tick < 60; tick += 1) {
      await runTurnIfWarranted(
        { gateway },
        { status: 'sleeping', trigger: 'heartbeat', request, budget },
      );
    }
    expect(calls()).toBe(1);
  });

  it('a paused agent queues the message instead of calling a model', async () => {
    const { provider, calls } = countingProvider();
    const gateway = new ModelGateway({
      routes: [
        {
          provider,
          providerSlug: 'counting',
          model: 'fake-small',
          maxSensitivity: 'secret',
          costRank: 1,
          enabled: true,
        },
      ],
    });

    for (const trigger of AGENT_TRIGGERS) {
      const outcome = await runTurnIfWarranted(
        { gateway },
        { status: 'paused', trigger, request, budget },
      );
      expect(outcome.called, trigger).toBe(false);
    }
    expect(calls()).toBe(0);
  });

  it('continues a step only when the tool result arrives', async () => {
    const { provider, calls } = countingProvider();
    const gateway = new ModelGateway({
      routes: [
        {
          provider,
          providerSlug: 'counting',
          model: 'fake-small',
          maxSensitivity: 'secret',
          costRank: 1,
          enabled: true,
        },
      ],
    });

    const heartbeat = await runTurnIfWarranted(
      { gateway },
      { status: 'waiting_tool', trigger: 'heartbeat', request, budget },
    );
    expect(heartbeat.called).toBe(false);

    const result = await runTurnIfWarranted(
      { gateway },
      { status: 'waiting_tool', trigger: 'tool_result', request, budget },
    );
    expect(result.called).toBe(true);
    expect(calls()).toBe(1);
  });

  it('does not spend on terminal or draft agents at all', async () => {
    const terminal: AgentStatus[] = ['draft', 'failed', 'terminated', 'archived'];
    const triggers: AgentTrigger[] = ['user_message', 'task_assigned', 'tool_result'];
    for (const status of terminal) {
      for (const trigger of triggers) {
        expect(decidesModelCall(status, trigger), `${status}/${trigger}`).toBe(false);
      }
    }
  });
});
