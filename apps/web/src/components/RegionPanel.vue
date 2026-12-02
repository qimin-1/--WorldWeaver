<script setup lang="ts">
/**
 * Region panel (§25.2, §26.1).
 *
 * A region is a place, so the panel answers three questions about it: what state is it in, who is
 * standing in it, and what work is happening there. The task list comes from the region endpoint
 * (presence-based), not from filtering the world snapshot — a task whose agent has left the region
 * must not appear as if it were still there.
 */
import { computed, ref, watch } from 'vue';

import { ApiFailure, api, type TaskView } from '../api.js';
import { worldStore } from '../store.js';

const props = defineProps<{ regionId: string }>();
const state = worldStore.state;

const tasks = ref<TaskView[]>([]);
const error = ref<string | null>(null);

const region = computed(
  () => state.view?.world.regions.find((item) => item.region_id === props.regionId) ?? null,
);

/** Health colour is presentation only; the word next to the dot carries the meaning. */
function healthColour(health: string): string {
  switch (health) {
    case 'healthy':
      return 'var(--accent)';
    case 'degraded':
      return 'var(--warn)';
    case 'unhealthy':
      return 'var(--danger)';
    default:
      return 'var(--text-faint)';
  }
}

const agentsHere = computed(() =>
  (state.view?.world.agents ?? []).filter((agent) => agent.region_id === props.regionId),
);

async function load(): Promise<void> {
  error.value = null;
  try {
    const result = await api.regionTasks(props.regionId);
    tasks.value = result.tasks;
  } catch (err) {
    error.value = err instanceof ApiFailure ? err.detail.message : 'could not load this region';
  }
}

watch(() => props.regionId, load, { immediate: true });
watch(() => state.view?.as_of_sequence, load);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>{{ region?.display_name ?? 'Region' }}</h2>
        <p class="dim mono" style="font-size: 11px">
          {{ region?.slug ?? props.regionId.slice(0, 8) }} · {{ region?.kind ?? 'unknown kind' }}
        </p>
      </div>
      <span v-if="region" class="chip">
        <span class="dot" :style="{ background: healthColour(region.health) }"></span
        >{{ region.health }}
      </span>
    </header>

    <section v-if="region" class="facts">
      <div class="fact">
        <span class="k">State</span>
        <span class="v">{{ region.state }}</span>
      </div>
      <div class="fact">
        <span class="k">Workers</span>
        <span class="v mono">{{ region.worker_count }}</span>
      </div>
      <div class="fact">
        <span class="k">Observers</span>
        <span class="v mono">{{ region.observer_count }}</span>
      </div>
      <div class="fact">
        <span class="k">Running tasks</span>
        <span class="v mono">{{ region.running_tasks }}</span>
      </div>
      <div class="fact">
        <span class="k">Pending approvals</span>
        <span class="v mono">{{ region.pending_approvals }}</span>
      </div>
    </section>

    <section>
      <h3 class="section-title">Agents present</h3>
      <p v-if="agentsHere.length === 0" class="dim empty">
        No agent is standing here. The region exists, but nobody is working in it.
      </p>
      <ul v-else class="rows">
        <li v-for="agent in agentsHere" :key="agent.agent_instance_id">
          <button class="row" @click="worldStore.selectAgent(agent.agent_instance_id)">
            <span class="dot activity-dot" :class="`a-${agent.activity}`"></span>
            <span class="row-main">
              <span class="row-title">{{ agent.display_name }}</span>
              <span class="faint row-sub">{{ agent.task_title ?? 'no task' }}</span>
            </span>
            <span class="chip">{{ agent.activity }}</span>
          </button>
        </li>
      </ul>
    </section>

    <section>
      <h3 class="section-title">Tasks in this region</h3>
      <p v-if="tasks.length === 0" class="dim empty">
        No task has an active presence session here.
      </p>
      <ul v-else class="rows">
        <li v-for="task in tasks" :key="task.task_id">
          <button class="row" @click="worldStore.selectTask(task.task_id)">
            <span class="row-main">
              <span class="row-title">{{ task.title }}</span>
              <span class="faint row-sub mono">priority {{ task.priority }}</span>
            </span>
            <span class="chip">{{ task.status }}</span>
          </button>
        </li>
      </ul>
    </section>

    <p v-if="error" class="err" role="alert">{{ error }}</p>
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

.section-title {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
  margin-bottom: 8px;
}

.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}

.row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-raised);
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.row:hover {
  background: var(--panel-hover);
}

.row-main {
  display: grid;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.row-title {
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-sub {
  font-size: 11px;
}

.empty {
  font-size: 12.5px;
  padding: 6px 0;
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
