import { describe, expect, it } from 'vitest';

import {
  AGENT_EVENTS,
  ALL_KNOWN_EVENT_TYPES,
  APPROVAL_EVENTS,
  CONTROL_EVENTS,
  FEEDBACK_EVENTS,
  KNOWLEDGE_EVENTS,
  MEMORY_EVENTS,
  MODEL_EVENTS,
  NODE_EVENTS,
  OBSERVATION_EVENTS,
  OPTIMIZATION_EVENTS,
  REGION_EVENTS,
  SCHEDULE_EVENTS,
  TASK_EVENTS,
  TOOL_EVENTS,
  VAULT_EVENTS,
  VERIFICATION_EVENTS,
  looksLikeEventType,
} from './events.js';

const FAMILIES = {
  agent: AGENT_EVENTS,
  region: REGION_EVENTS,
  task: TASK_EVENTS,
  tool: TOOL_EVENTS,
  approval: APPROVAL_EVENTS,
  control: CONTROL_EVENTS,
  vault: VAULT_EVENTS,
  node: NODE_EVENTS,
  model: MODEL_EVENTS,
  observation: OBSERVATION_EVENTS,
  memory: MEMORY_EVENTS,
  knowledge: KNOWLEDGE_EVENTS,
  optimization: OPTIMIZATION_EVENTS,
  feedback: FEEDBACK_EVENTS,
  verification: VERIFICATION_EVENTS,
  schedule: SCHEDULE_EVENTS,
} as const;

describe('event catalogue (§38)', () => {
  it('includes every event family, not just the original eight', () => {
    for (const [family, events] of Object.entries(FAMILIES)) {
      for (const eventType of Object.values(events)) {
        expect(ALL_KNOWN_EVENT_TYPES, `${family}: ${eventType}`).toContain(eventType);
      }
    }
  });

  it('has no duplicate event type', () => {
    expect(new Set(ALL_KNOWN_EVENT_TYPES).size).toBe(ALL_KNOWN_EVENT_TYPES.length);
  });

  it('only contains dotted past-tense event names', () => {
    for (const eventType of ALL_KNOWN_EVENT_TYPES) {
      expect(looksLikeEventType(eventType), eventType).toBe(true);
    }
  });
});
