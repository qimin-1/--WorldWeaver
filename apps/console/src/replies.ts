/**
 * Finding an agent's reply in its conversation.
 *
 * The message API lists a conversation oldest first, and an agent that has answered before
 * always has an older reply above the new one. "The reply" therefore means the newest assistant
 * message. Taking the first one found made every reply after the agent's first look like no reply
 * at all, so the console never reported it.
 */

import type { AgentDetail } from './api';

type Message = AgentDetail['messages'][number];

/** The agent's newest reply, or `undefined` while it has never answered. */
export function newestReply(messages: readonly Message[]): Message | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.kind === 'assistant') return message;
  }
  return undefined;
}
