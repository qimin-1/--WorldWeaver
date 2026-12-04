<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { Search, Globe, Bot, ListChecks, ArrowRight } from 'lucide-vue-next';

import { store } from '../store';
import { label } from '../labels';

const s = store.state;
const query = ref('');
const active = ref(0);
const input = ref<HTMLInputElement | null>(null);

interface Hit {
  key: string;
  kind: '区域' | '智能体' | '任务';
  title: string;
  sub: string;
  go: () => void;
}

const hits = computed<Hit[]>(() => {
  const q = query.value.trim().toLowerCase();
  const out: Hit[] = [];
  for (const region of store.regions.value) {
    if (
      q.length > 0 &&
      !region.display_name.toLowerCase().includes(q) &&
      !region.slug.toLowerCase().includes(q)
    )
      continue;
    out.push({
      key: `r-${region.region_id}`,
      kind: '区域',
      title: region.display_name,
      sub: `${region.slug} · ${label.health(region.health)}`,
      go: () => void store.selectRegion(region.region_id),
    });
  }
  for (const agent of store.agents.value) {
    if (q.length > 0 && !agent.display_name.toLowerCase().includes(q)) continue;
    out.push({
      key: `a-${agent.agent_instance_id}`,
      kind: '智能体',
      title: agent.display_name,
      sub: `${label.role(agent.role)} · ${label.activity(agent.activity)}`,
      go: () => void store.selectAgent(agent.agent_instance_id),
    });
  }
  for (const task of store.tasks.value) {
    if (q.length > 0 && !task.title.toLowerCase().includes(q)) continue;
    out.push({
      key: `t-${task.task_id}`,
      kind: '任务',
      title: task.title,
      sub: label.taskStatus(task.status),
      go: () => void store.selectTask(task.task_id),
    });
  }
  return out.slice(0, 24);
});

watch(
  () => s.commandOpen,
  async (open) => {
    if (!open) {
      query.value = '';
      active.value = 0;
      return;
    }
    await nextTick();
    input.value?.focus();
  },
);

watch(query, () => {
  active.value = 0;
});

function choose(hit: Hit): void {
  store.closeCommand();
  hit.go();
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    store.closeCommand();
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    active.value = Math.min(hits.value.length - 1, active.value + 1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    active.value = Math.max(0, active.value - 1);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const hit = hits.value[active.value];
    if (hit !== undefined) choose(hit);
  }
}

function iconFor(kind: Hit['kind']): unknown {
  return kind === '区域' ? Globe : kind === '智能体' ? Bot : ListChecks;
}
</script>

<template>
  <Transition name="fade">
    <div v-if="s.commandOpen" class="scrim" @click.self="store.closeCommand()">
      <div class="cmd" role="dialog" aria-modal="true" aria-label="搜索" @keydown="onKey">
        <div class="cmd__input">
          <Search :size="16" />
          <input
            ref="input"
            v-model="query"
            class="cmd__field"
            placeholder="搜索区域、智能体、任务"
            aria-label="搜索"
            spellcheck="false"
          />
          <kbd>Esc</kbd>
        </div>

        <ul v-if="hits.length > 0" class="cmd__list" role="listbox">
          <li
            v-for="(hit, index) in hits"
            :key="hit.key"
            role="option"
            :aria-selected="index === active"
          >
            <button
              class="cmd__row"
              :class="{ 'cmd__row--on': index === active }"
              type="button"
              @mouseenter="active = index"
              @click="choose(hit)"
            >
              <component :is="iconFor(hit.kind)" :size="15" class="cmd__ico" />
              <span class="cmd__main">
                <span class="cmd__title truncate">{{ hit.title }}</span>
                <span class="cmd__sub truncate">{{ hit.sub }}</span>
              </span>
              <span class="chip">{{ hit.kind }}</span>
              <ArrowRight :size="13" class="cmd__go" />
            </button>
          </li>
        </ul>
        <p v-else class="cmd__none">没有匹配项</p>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.scrim {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: start center;
  padding: 12vh var(--s-4) var(--s-4);
  background: rgba(27, 31, 38, 0.32);
  backdrop-filter: blur(10px);
}

.cmd {
  width: 100%;
  max-width: 560px;
  background: var(--bg-2);
  border: 1px solid var(--line-2);
  border-radius: var(--r-4);
  box-shadow: var(--sh-3);
  overflow: hidden;
}

.cmd__input {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: 0 var(--s-4);
  height: 52px;
  border-bottom: 1px solid var(--line-1);
  color: var(--ink-4);
}
.cmd__field {
  flex: 1;
  background: none;
  border: 0;
  outline: none;
  font-size: var(--t-16);
  color: var(--ink-1);
}
.cmd__field::placeholder {
  color: var(--ink-4);
}
.cmd__input kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--bg-3);
  border: 1px solid var(--line-1);
  color: var(--ink-3);
}

.cmd__list {
  max-height: 52vh;
  overflow-y: auto;
  padding: var(--s-2);
}
.cmd__row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-2);
  text-align: left;
}
.cmd__row--on {
  background: var(--bg-3);
}
.cmd__ico {
  color: var(--ink-4);
  flex: none;
}
.cmd__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.cmd__title {
  font-size: var(--t-14);
  color: var(--ink-1);
}
.cmd__sub {
  font-size: var(--t-12);
  color: var(--ink-4);
}
.cmd__go {
  color: var(--ink-4);
  flex: none;
  opacity: 0;
}
.cmd__row--on .cmd__go {
  opacity: 1;
}

.cmd__none {
  padding: var(--s-6);
  text-align: center;
  font-size: var(--t-13);
  color: var(--ink-4);
}
</style>
