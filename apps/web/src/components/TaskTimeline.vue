<script setup lang="ts">
/**
 * Task timeline (§26.3, §29.3).
 *
 * The three views the spec asks for are all here in one panel: the task and its attempts, the event
 * timeline, and (when present) evidence in the event payloads. Attempts are shown separately because
 * a late attempt must not look like the current one (§30.6).
 */
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure, api, type TaskDetail } from '../api.js';
import { worldStore } from '../store.js';

const props = defineProps<{ taskId: string }>();
const state = worldStore.state;

const detail = ref<TaskDetail | null>(null);
const error = ref<string | null>(null);

/** Feedback form: a user saying "this is wrong" is the review region's most useful input (§13.4). */
const feedbackKind = ref('incorrect');
const feedbackNote = ref('');
const feedbackState = ref<string | null>(null);
const sendingFeedback = ref(false);

async function reportProblem(): Promise<void> {
  if (feedbackNote.value.trim().length === 0 || sendingFeedback.value) return;
  sendingFeedback.value = true;
  feedbackState.value = null;
  try {
    await api.recordFeedback({
      taskId: props.taskId,
      kind: feedbackKind.value,
      note: feedbackNote.value.trim(),
    });
    feedbackNote.value = '';
    feedbackState.value = 'Recorded. The review region can pick it up as a sample.';
    await worldStore.refresh();
  } catch (err) {
    feedbackState.value =
      err instanceof ApiFailure ? err.detail.message : 'feedback was not accepted';
  } finally {
    sendingFeedback.value = false;
  }
}

/** The projection knows who is running the task; the timeline links back to that agent. */
const agentId = computed(
  () =>
    state.view?.world.tasks.find((task) => task.task_id === props.taskId)?.agent_instance_id ??
    null,
);

async function load(): Promise<void> {
  error.value = null;
  try {
    detail.value = await api.task(props.taskId);
  } catch (err) {
    error.value = err instanceof ApiFailure ? err.detail.message : 'could not load this task';
  }
}

const STATUS_TONE: Record<string, string> = {
  succeeded: 'ok',
  failed: 'bad',
  cancelled: 'neutral',
  partially_succeeded: 'warn',
  result_unknown: 'unknown',
  running: 'live',
  verifying: 'live',
  waiting_tool: 'live',
};

function tone(status: string): string {
  return STATUS_TONE[status] ?? 'neutral';
}

onMounted(load);
watch(() => props.taskId, load);
watch(() => state.view?.as_of_sequence, load);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>{{ detail?.task.title ?? 'Task' }}</h2>
        <p class="dim mono" style="font-size: 11px">{{ props.taskId }}</p>
      </div>
      <span v-if="detail" class="chip" :class="tone(detail.task.status)">
        {{ detail.task.status.replace('_', ' ') }}
      </span>
    </header>

    <p v-if="detail" class="goal">{{ detail.task.goal }}</p>

    <button v-if="agentId" class="back" @click="worldStore.selectAgent(agentId)">
      ← Back to the agent running this task
    </button>

    <section v-if="detail" class="meta">
      <span class="chip mono">priority {{ detail.task.priority }}</span>
      <span class="chip mono">spent {{ detail.task.spent_model_minor }} minor</span>
      <span class="chip mono"
        >started
        {{
          detail.task.started_at ? new Date(detail.task.started_at).toLocaleTimeString() : '—'
        }}</span
      >
      <span v-if="detail.task.finished_at" class="chip mono">
        finished {{ new Date(detail.task.finished_at).toLocaleTimeString() }}
      </span>
    </section>

    <section v-if="detail && detail.attempts.length > 0">
      <h3 class="section-title">Attempts</h3>
      <ul class="attempts">
        <li
          v-for="attempt in detail.attempts"
          :key="attempt.id"
          :class="{ superseded: attempt.superseded }"
        >
          <span class="mono">#{{ attempt.attempt_no }}</span>
          <span class="chip" :class="tone(attempt.status)">{{ attempt.status }}</span>
          <span v-if="attempt.superseded" class="chip warn">superseded</span>
          <span v-if="attempt.error_code" class="mono faint">{{ attempt.error_code }}</span>
          <span class="faint mono grow">
            {{ attempt.started_at ? new Date(attempt.started_at).toLocaleTimeString() : '—' }}
          </span>
        </li>
      </ul>
    </section>

    <section>
      <h3 class="section-title">Timeline</h3>
      <div v-if="(detail?.timeline.length ?? 0) === 0" class="dim empty">
        No events recorded for this task yet.
      </div>
      <ol class="timeline">
        <!-- The ordinal is this list's position, not the event's aggregate sequence: a task
             timeline mixes events from the task, its attempts and its approvals, and those
             sequences restart at 1 per aggregate (§7.2). -->
        <li v-for="(event, index) in detail?.timeline ?? []" :key="event.event_id">
          <span class="seq mono">{{ index + 1 }}</span>
          <div class="entry">
            <div class="entry-head">
              <span class="type mono">{{ event.type }}</span>
              <span class="faint mono" style="font-size: 10.5px">
                {{ new Date(event.occurred_at).toLocaleTimeString() }}
              </span>
            </div>
            <pre v-if="Object.keys(event.data).length > 0" class="payload mono">{{
              JSON.stringify(event.data, null, 2)
            }}</pre>
          </div>
        </li>
      </ol>
    </section>

    <section class="report">
      <h3 class="section-title">Result not right?</h3>
      <div class="report-row">
        <select v-model="feedbackKind" aria-label="feedback kind">
          <option value="incorrect">incorrect</option>
          <option value="slow">slow</option>
          <option value="too_expensive">too expensive</option>
          <option value="unsafe">unsafe</option>
          <option value="missing_evidence">missing evidence</option>
          <option value="other">other</option>
        </select>
        <input
          v-model="feedbackNote"
          type="text"
          placeholder="What went wrong?"
          @keydown.enter="reportProblem"
        />
        <button
          class="primary"
          :disabled="sendingFeedback || feedbackNote.trim().length === 0"
          @click="reportProblem"
        >
          {{ sendingFeedback ? 'Sending…' : 'Report' }}
        </button>
      </div>
      <p v-if="feedbackState" class="faint small">{{ feedbackState }}</p>
    </section>

    <p v-if="error" class="err" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.panel-body {
  padding: 16px;
  display: grid;
  gap: 16px;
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

.report {
  display: grid;
  gap: 8px;
}

.report-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.report-row select,
.report-row input {
  padding: 6px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-raised);
  color: var(--text);
  font-size: 12px;
}

.report-row input {
  flex: 1;
  min-width: 140px;
}

.small {
  font-size: 11.5px;
}

.goal {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: var(--bg-raised);
  border: 1px solid var(--border);
  font-size: 12.5px;
  white-space: pre-wrap;
}

.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.back {
  justify-self: start;
  padding: 4px 0;
  border: none;
  background: none;
  color: var(--info);
  font-size: 12px;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.section-title {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
  margin-bottom: 8px;
}

.attempts {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}

.attempts li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  border: 1px solid var(--border);
  font-size: 12px;
}

.attempts li.superseded {
  opacity: 0.6;
}

.grow {
  margin-left: auto;
}

.timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}

.timeline li {
  display: grid;
  grid-template-columns: 44px 1fr;
  gap: 10px;
}

.seq {
  font-size: 10.5px;
  color: var(--text-faint);
  text-align: right;
  padding-top: 3px;
}

.entry {
  border-left: 1px solid var(--border-strong);
  padding-left: 12px;
  display: grid;
  gap: 4px;
}

.entry-head {
  display: flex;
  justify-content: space-between;
  gap: 10px;
}

.type {
  font-size: 12px;
  color: var(--info);
}

.payload {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--border);
  font-size: 11px;
  overflow-x: auto;
  max-height: 180px;
}

.empty {
  font-size: 12.5px;
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}

.chip.ok {
  color: var(--accent);
  border-color: var(--accent-dim);
}
.chip.bad {
  color: var(--danger);
  border-color: #71222b;
}
.chip.warn {
  color: var(--warn);
  border-color: #6b5320;
}
.chip.unknown {
  color: #e879b9;
  border-color: #6d3153;
}
.chip.live {
  color: var(--info);
  border-color: #245a75;
}
</style>
