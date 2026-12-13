<script setup lang="ts">
/**
 * The agent conversation.
 *
 * A bounded scroll area that opens on the newest message: the panel renders the latest page
 * first, and older messages are revealed only when the reader asks. Loading a page preserves the
 * reader's scroll position, so history does not jump under the pointer.
 */
import { computed, nextTick, ref, watch } from 'vue';
import { ChevronUp } from 'lucide-vue-next';

import type { AgentDetail } from '../api';
import MessageBody from './MessageBody.vue';

type Message = AgentDetail['messages'][number];

const props = defineProps<{
  messages: readonly Message[];
  agentName: string;
  userId: string | null;
  conversationKey: string;
}>();

const PAGE = 8;
const visible = ref(PAGE);
const scroller = ref<HTMLElement | null>(null);

const hiddenCount = computed(() => Math.max(0, props.messages.length - visible.value));
const hasEarlier = computed(() => hiddenCount.value > 0);
const shown = computed(() =>
  props.messages.slice(Math.max(0, props.messages.length - visible.value)),
);

function isMine(message: Message): boolean {
  if (message.kind === 'assistant') return false;
  return props.userId !== null && message.body.from === props.userId;
}

function sender(message: Message): string {
  if (isMine(message)) return '我';
  return message.kind === 'assistant' ? props.agentName : '其他用户';
}

function chatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return date.toLocaleString('zh-CN', {
    hour12: false,
    ...(sameDay ? {} : { month: '2-digit', day: '2-digit' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

function scrollToBottom(smooth = false): void {
  const element = scroller.value;
  if (element === null) return;
  const last = element.lastElementChild;
  // A reply taller than the window is read from its first line: scrolling to the end of a long
  // message would open the panel on its final paragraph.
  if (last instanceof HTMLElement && last.offsetHeight > element.clientHeight) {
    element.scrollTo({
      top: Math.max(0, last.offsetTop - 8),
      behavior: smooth ? 'smooth' : 'auto',
    });
    return;
  }
  element.scrollTo({ top: element.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function nearBottom(): boolean {
  const element = scroller.value;
  if (element === null) return true;
  return element.scrollHeight - element.scrollTop - element.clientHeight < 56;
}

function lastIsMine(): boolean {
  const last = props.messages[props.messages.length - 1];
  return last !== undefined && isMine(last);
}

watch(
  () => props.conversationKey,
  () => {
    visible.value = PAGE;
    void nextTick(() => scrollToBottom());
  },
  { immediate: true },
);

watch(
  () => props.messages.length,
  (next, previous) => {
    if (next <= previous) return;
    // The first population after opening the panel is not "new activity above an existing
    // view": the reader expects the newest message, not the top of the conversation.
    if (previous === 0) {
      void nextTick(() => scrollToBottom());
      return;
    }
    const stick = nearBottom() || lastIsMine();
    if (stick) void nextTick(() => scrollToBottom(next > previous + 1));
  },
);

function loadEarlier(): void {
  const element = scroller.value;
  const height = element?.scrollHeight ?? 0;
  const top = element?.scrollTop ?? 0;
  visible.value += PAGE;
  void nextTick(() => {
    if (element !== null) element.scrollTop = element.scrollHeight - height + top;
  });
}
</script>

<template>
  <section class="chat">
    <div v-if="hasEarlier" class="chat__tools">
      <button class="chat__earlier" type="button" @click="loadEarlier">
        <ChevronUp :size="12" />
        <span>载入更早消息</span>
        <span class="chat__count">{{ hiddenCount }}</span>
      </button>
    </div>

    <div ref="scroller" class="chat__scroll" aria-live="polite">
      <p v-if="messages.length === 0" class="chat__empty">还没有消息</p>

      <article
        v-for="message in shown"
        :key="message.id"
        class="chat__msg"
        :class="{ 'chat__msg--mine': isMine(message) }"
      >
        <div class="chat__meta">
          <span class="chat__who">{{ sender(message) }}</span>
          <time class="chat__time">{{ chatTime(message.created_at) }}</time>
        </div>
        <div class="chat__bubble">
          <MessageBody :text="message.body.text ?? ''" />
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.chat {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  min-width: 0;
}

.chat__scroll {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: min(46vh, 400px);
  overflow-y: auto;
  padding: 2px 2px 6px;
  scrollbar-width: thin;
  scrollbar-color: var(--line-2) transparent;
}
.chat__scroll::-webkit-scrollbar {
  width: 7px;
}
.chat__scroll::-webkit-scrollbar-thumb {
  background: var(--line-2);
  border-radius: var(--r-pill);
}
.chat__scroll::-webkit-scrollbar-track {
  background: transparent;
}

.chat__tools {
  display: flex;
  justify-content: center;
}

.chat__earlier {
  align-self: center;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-pill);
  background: var(--bg-1);
  color: var(--ink-3);
  font-size: var(--t-11);
  cursor: pointer;
  transition:
    color var(--fast) var(--ease),
    border-color var(--fast) var(--ease);
}
.chat__earlier:hover {
  color: var(--ink-1);
  border-color: var(--line-2);
}
.chat__count {
  min-width: 18px;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--bg-3);
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
  line-height: 16px;
  text-align: center;
}

.chat__empty {
  margin: 4px 0;
  padding: 18px 12px;
  border: 1px dashed var(--line-2);
  border-radius: var(--r-2);
  color: var(--ink-4);
  font-size: var(--t-12);
  text-align: center;
}

.chat__msg {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  min-width: 0;
}
.chat__msg--mine {
  align-items: flex-end;
}

.chat__meta {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 0 4px;
}
.chat__msg--mine .chat__meta {
  flex-direction: row-reverse;
}
.chat__who {
  font-size: var(--t-11);
  font-weight: 600;
  color: var(--ink-3);
}
.chat__msg--mine .chat__who {
  color: var(--teal);
}
.chat__time {
  font-size: 10.5px;
  color: var(--ink-4);
  font-variant-numeric: tabular-nums;
}

.chat__bubble {
  max-width: 92%;
  min-width: 0;
  padding: 9px 12px;
  border: 1px solid var(--line-1);
  border-radius: 14px 14px 14px 4px;
  background: var(--bg-2);
  box-shadow: var(--sh-1);
  color: var(--ink-1);
  font-size: var(--t-13);
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.chat__msg--mine .chat__bubble {
  border-color: var(--teal-line);
  border-radius: 14px 14px 4px 14px;
  background: var(--teal-dim);
}
</style>
