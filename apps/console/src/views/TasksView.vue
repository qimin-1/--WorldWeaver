<script setup lang="ts">
import { computed, ref } from 'vue';
import { ListChecks } from 'lucide-vue-next';

import { store } from '../store';
import { dateTime, duration, label, money, shortId } from '../labels';

const s = store.state;
const filter = ref<'all' | 'active' | 'failed'>('all');

const rows = computed(() => {
  const source = s.taskRows.length > 0 ? s.taskRows : [];
  return source.filter((task) => {
    if (filter.value === 'active') return ['running', 'queued', 'verifying'].includes(task.status);
    if (filter.value === 'failed') return ['failed', 'result_unknown'].includes(task.status);
    return true;
  });
});

const counts = computed(() => {
  const map: Record<string, number> = {};
  for (const task of s.taskRows) map[task.status] = (map[task.status] ?? 0) + 1;
  return map;
});

function elapsed(task: { started_at: string | null; finished_at: string | null }): string {
  if (task.started_at === null) return '—';
  const end = task.finished_at === null ? Date.now() : new Date(task.finished_at).getTime();
  return duration((end - new Date(task.started_at).getTime()) / 1000);
}

/** Who is waiting on what: the unfinished work, oldest first, with what each one waits on. */
const waiting = computed(() => s.waiting?.items ?? []);
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>任务</h1>
        <p>{{ s.taskRows.length }} 条记录</p>
      </div>
      <div class="tabs" role="tablist">
        <button
          v-for="tab in ['all', 'active', 'failed'] as const"
          :key="tab"
          class="tab"
          :class="{ 'tab--on': filter === tab }"
          type="button"
          role="tab"
          :aria-selected="filter === tab"
          @click="filter = tab"
        >
          {{ tab === 'all' ? '全部' : tab === 'active' ? '进行中' : '失败 / 未知' }}
        </button>
      </div>
    </header>

    <div class="strip">
      <div v-for="(count, status) in counts" :key="status" class="strip__cell">
        <span class="chip" :class="`chip-${label.taskTone(String(status))}`">
          {{ label.taskStatus(String(status)) }}
        </span>
        <span class="strip__n num">{{ count }}</span>
      </div>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2>谁在等什么</h2>
        <span class="chip">{{ s.waiting?.total ?? 0 }}</span>
      </div>
      <div v-if="waiting.length === 0" class="empty">
        <p>没有未完成的任务</p>
      </div>
      <div v-else class="table">
        <div class="table__row table__row--wait table__row--head">
          <span>标题</span>
          <span>状态</span>
          <span>执行者</span>
          <span>卡在</span>
          <span class="num">已等</span>
          <span class="num">花费 / 上限</span>
        </div>
        <button
          v-for="item in waiting"
          :key="item.task_id"
          class="table__row table__row--wait table__row--btn"
          :class="{ 'table__row--on': s.selectedTaskId === item.task_id }"
          type="button"
          @click="store.selectTask(item.task_id)"
        >
          <span class="table__strong truncate">
            {{ item.title }}
            <small class="mono">{{ shortId(item.task_id) }}</small>
          </span>
          <span>
            <span class="chip" :class="`chip-${label.taskTone(item.status)}`">
              <span class="dot" />{{ label.taskStatus(item.status) }}
            </span>
          </span>
          <span class="mono">
            {{ item.agent_instance_id === null ? '未指派' : shortId(item.agent_instance_id) }}
          </span>
          <span>
            <span v-if="item.awaiting_approval > 0" class="chip chip-amber">
              等审批 {{ item.awaiting_approval }}
            </span>
            <span v-else-if="item.agent_status === null" class="chip">等指派</span>
            <span v-else class="chip">{{ label.activity(item.agent_status) }}</span>
          </span>
          <span class="num">{{ duration(item.oldest_waiting_seconds) }}</span>
          <span class="num">
            {{ money(item.spent_model_minor) }}
            <small>/ {{ money(item.budget_minor) }}</small>
          </span>
        </button>
      </div>
    </section>

    <section class="panel">
      <div v-if="rows.length === 0" class="empty">
        <ListChecks :size="26" />
        <p>没有符合条件的任务</p>
      </div>
      <div v-else class="table">
        <div class="table__row table__row--head">
          <span>标题</span>
          <span>状态</span>
          <span class="num">优先级</span>
          <span>开始</span>
          <span class="num">耗时</span>
          <span class="num">花费</span>
        </div>
        <button
          v-for="task in rows"
          :key="task.id"
          class="table__row table__row--btn"
          :class="{ 'table__row--on': s.selectedTaskId === task.id }"
          type="button"
          @click="store.selectTask(task.id)"
        >
          <span class="table__strong truncate">
            {{ task.title }}
            <small class="mono">{{ shortId(task.id) }}</small>
          </span>
          <span>
            <span class="chip" :class="`chip-${label.taskTone(task.status)}`">
              <span class="dot" />{{ label.taskStatus(task.status) }}
            </span>
          </span>
          <span class="num">{{ task.priority }}</span>
          <span class="mono">{{ dateTime(task.started_at) }}</span>
          <span class="num">{{ elapsed(task) }}</span>
          <span class="num">{{ money(task.spent_model_minor) }}</span>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.page {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--s-6) var(--s-8) var(--s-10);
  display: flex;
  flex-direction: column;
  gap: var(--s-5);
}

.page__head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--s-4);
}
.page__head h1 {
  font-size: var(--t-28);
  font-weight: 680;
  letter-spacing: -0.02em;
}
.page__head p {
  margin-top: 2px;
  font-size: var(--t-13);
  color: var(--ink-3);
}

.tabs {
  display: inline-flex;
  padding: 3px;
  border-radius: var(--r-2);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}
.tab {
  height: 28px;
  padding: 0 var(--s-3);
  border-radius: 7px;
  font-size: var(--t-12);
  font-weight: 550;
  color: var(--ink-3);
  transition:
    background var(--fast) var(--ease),
    color var(--fast) var(--ease);
}
.tab:hover {
  color: var(--ink-1);
}
.tab--on {
  background: var(--bg-4);
  color: var(--ink-1);
}

.strip {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.strip__cell {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  border-radius: var(--r-2);
}
.strip__n {
  font-size: var(--t-16);
  font-weight: 650;
}

.table {
  display: flex;
  flex-direction: column;
}
.table__row {
  display: grid;
  grid-template-columns: 2.4fr 1fr 0.6fr 1.3fr 0.8fr 0.7fr;
  gap: var(--s-4);
  align-items: center;
  padding: var(--s-3) var(--s-5);
  border-bottom: 1px solid var(--line-1);
  font-size: var(--t-13);
  color: var(--ink-2);
  text-align: left;
  width: 100%;
}
.table__row:last-child {
  border-bottom: 0;
}
.table__row--head {
  font-size: var(--t-11);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-4);
  font-weight: 600;
}
.table__row--btn {
  transition: background var(--fast) var(--ease);
}
.table__row--btn:hover {
  background: var(--bg-3);
}
.table__row--on {
  background: var(--teal-dim);
}
.table__row--wait {
  grid-template-columns: 2fr 1fr 0.9fr 1fr 0.8fr 1.1fr;
}
.table__row--wait small {
  color: var(--ink-4);
  font-weight: 400;
}
.table__strong {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
  color: var(--ink-1);
  font-weight: 550;
}
.table__strong small {
  font-size: var(--t-11);
  color: var(--ink-4);
  font-weight: 400;
}

@media (max-width: 900px) {
  .page {
    padding: var(--s-4);
  }
  .table__row {
    grid-template-columns: 1fr auto;
  }
  .table__row--head {
    display: none;
  }
  .table__row > span:nth-child(n + 3) {
    display: none;
  }
}
</style>
