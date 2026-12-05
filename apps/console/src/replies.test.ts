import { describe, expect, it } from 'vitest';

import type { AgentDetail } from './api';
import { newestReply } from './replies';

type Message = AgentDetail['messages'][number];

const said = (id: string, kind: string): Message => ({
  id,
  kind,
  body: { text: id },
  claimed_at: null,
  created_at: '2026-12-05T00:00:00.000Z',
});

describe('newestReply', () => {
  it('returns the newest reply, not the first one the agent ever gave', () => {
    const messages = [
      said('question-1', 'suggestion'),
      said('answer-1', 'assistant'),
      said('question-2', 'suggestion'),
      said('answer-2', 'assistant'),
    ];

    expect(newestReply(messages)?.id).toBe('answer-2');
  });

  it('is the last reply even when the user has written again since', () => {
    const messages = [said('answer-1', 'assistant'), said('question-2', 'suggestion')];

    expect(newestReply(messages)?.id).toBe('answer-1');
  });

  it('is nothing before the agent has ever answered', () => {
    expect(newestReply([])).toBeUndefined();
    expect(newestReply([said('question-1', 'suggestion')])).toBeUndefined();
  });
});
