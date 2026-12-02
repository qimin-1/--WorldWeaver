<script setup lang="ts">
/**
 * Agent panel (§26.1, §26.2).
 *
 * Shows what the agent is doing, where it is, and the conversation. The chat is honest about what a
 * message does: it is classified and queued, not injected into the running step (§8.5). The panel
 * says which of those happened instead of implying instant interruption.
 */
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure, api, type AgentDetail } from '../api.js';
import { worldStore } from '../store.js';

const props = defineProps<{ agentId: string }>();
const state = worldStore.state;

const detail = ref<AgentDetail | null>(null);
const draft = ref('');
const sending = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

const summary = computed(
  () => state.view?.world.agents.find((agent) => agent.agent_instance_id === props.agentId) ?? null,
);

const regionName = computed(() => {
  const regionId = summary.value?.region_id;
  if (regionId === null || regionId === undefined) return null;
  return (
    state.view?.world.regions.find((region) => region.region_id === regionId)?.display_name ?? null
  );
});

async function load(): Promise<void> {
  error.value = null;
  try {
    detail.value = await api.agent(props.agentId);
  } catch (err) {
    error.value = err instanceof ApiFailure ? err.detail.message : 'could not load this agent';
  }
}

async function send(): Promise<void> {
  const text = draft.value.trim();
  if (text.length === 0 || sending.value) return;
  sending.value = true;
  error.value = null;
  notice.value = null;
  try {
    const result = await api.sendMessage(props.agentId, text);
    draft.value = '';
    // Say what actually happens to the message; it is queued until the agent's next safe step.
    notice.value =
      result.kind === 'control'
        ? 'Control message queued — the control plane handles it immediately.'
        : `Message classified as “${result.kind.replace('_', ' ')}” and queued for the next safe step.`;
    await load();
    await worldStore.refresh();
  } catch (err) {
    error.value = err instanceof ApiFailure ? err.detail.message : 'message was not accepted';
  } finally {
    sending.value = false;
  }
}

onMounted(load);
watch(() => props.agentId, load);
watch(() => state.view?.as_of_sequence, load);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>{{ summary?.display_name ?? detail?.agent.display_name ?? 'Agent' }}</h2>
        <p class="dim mono" style="font-size: 11px">
          {{ summary?.role ?? detail?.agent.role }} · {{ props.agentId.slice(0, 8) }}
        </p>
      </div>
      <span v-if="summary" class="chip" :class="`a-${summary.activity}`">
        <span class="dot activity-dot"></span>{{ summary.activity }}
      </span>
    </header>

    <section v-if="summary" class="facts">
      <div class="fact">
        <span class="k">Location</span>
        <span class="v">{{ regionName ?? 'not in a region' }}</span>
      </div>
      <div class="fact">
        <span class="k">Task</span>
        <button v-if="summary.task_id" class="link" @click="worldStore.selectTask(summary.task_id)">
          {{ summary.task_title ?? summary.task_id.slice(0, 8) }}
        </button>
        <span v-else class="v dim">none</span>
      </div>
      <div class="fact">
        <span class="k">Step</span>
        <span class="v">{{ summary.current_step ?? '—' }}</span>
      </div>
      <div class="fact">
        <span class="k">Last progress</span>
        <span class="v mono">{{
          summary.last_progress_at ? new Date(summary.last_progress_at).toLocaleTimeString() : '—'
        }}</span>
      </div>
      <p v-if="summary.possibly_stalled" class="stalled" role="status">
        Possibly stalled: no progress for a while. The agent may be waiting on a slow tool.
      </p>
    </section>

    <section class="chat">
      <h3 class="section-title">Conversation</h3>
      <div v-if="(detail?.messages.length ?? 0) === 0" class="dim empty">
        No messages yet. Anything you send is classified and queued.
      </div>
      <ul class="messages">
        <li
          v-for="message in detail?.messages ?? []"
          :key="message.id"
          class="message"
          :class="message.kind"
        >
          <div class="message-head">
            <span class="kind">{{ message.kind.replace('_', ' ') }}</span>
            <span class="faint mono" style="font-size: 10.5px">
              {{ new Date(message.created_at).toLocaleTimeString() }}
            </span>
          </div>
          <p class="text">{{ message.body.text ?? '(no text)' }}</p>
        </li>
      </ul>
    </section>

    <section class="composer">
      <label for="msg" class="section-title">Message this agent</label>
      <textarea
        id="msg"
        v-model="draft"
        rows="3"
        placeholder="Ask for status, suggest a change, or give a new task…"
        @keydown.meta.enter="send"
        @keydown.ctrl.enter="send"
      ></textarea>
      <div class="composer-actions">
        <span class="faint" style="font-size: 11px">Ctrl/⌘ + Enter to send</span>
        <button class="primary" :disabled="sending || draft.trim().length === 0" @click="send">
          {{ sending ? 'Sending…' : 'Send' }}
        </button>
      </div>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>
      <p v-if="error" class="err" role="alert">{{ error }}</p>
    </section>
  </div>
</template>

<style scoped>
.panel-body {
  padding: 16px;
  display: grid;
  gap: 18px;
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.head h2 {
  font-size: 16px;
}

.facts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 16px;
  padding: 12px 14px;
  border-radius: var(--radius);
  background: var(--bg-raised);
  border: 1px solid var(--border);
}

.fact {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.k {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-faint);
}

.v {
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.link {
  border: none;
  background: none;
  padding: 0;
  text-align: left;
  color: var(--info);
  font-size: 12.5px;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.stalled {
  grid-column: 1 / -1;
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: rgba(245, 181, 68, 0.1);
  border: 1px solid rgba(245, 181, 68, 0.35);
  color: var(--warn);
  font-size: 12px;
}

.section-title {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
  margin-bottom: 8px;
}

.messages {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}

.message {
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  border: 1px solid var(--border);
  border-left: 2px solid var(--border-strong);
}

.message.control {
  border-left-color: var(--danger);
}
.message.change_request {
  border-left-color: var(--warn);
}
.message.query {
  border-left-color: var(--info);
}
.message.new_task {
  border-left-color: var(--violet);
}
.message.suggestion {
  border-left-color: var(--accent-dim);
}

.message-head {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 3px;
}

.kind {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-dim);
}

.text {
  margin: 0;
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-word;
}

.empty {
  font-size: 12.5px;
  padding: 10px 0;
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
}

.notice {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--accent);
}

.err {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
