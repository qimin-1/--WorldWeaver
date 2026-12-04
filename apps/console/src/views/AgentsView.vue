<script setup lang="ts">
import { computed } from 'vue';
import { Bot, Clock, AlertTriangle } from 'lucide-vue-next';

import { store } from '../store';
import { ago, label, money, shortId } from '../labels';

const s = store.state;

const rows = computed(() => {
  const merged = store.agents.value.map((agent) => {
    const row = s.agentRows.find((r) => r.id === agent.agent_instance_id);
    const crashed = s.crashed.find((c) => c.id === agent.agent_instance_id);
    return {
      agent,
      row,
      staleSeconds: crashed?.staleForSeconds ?? null,
      heartbeat: crashed?.lastHeartbeatAt ?? null,
    };
  });
  const rank = (activity: string): number => {
    if (activity === 'reasoning' || activity === 'executing') return 0;
    if (activity === 'waiting_approval' || activity === 'waiting_tool') return 1;
    if (activity === 'result_unknown' || activity === 'failed' || activity === 'blocked') return 2;
    if (activity === 'idle' || activity === 'queued') return 3;
    return 4;
  };
  return merged.sort((a, b) => rank(a.agent.activity) - rank(b.agent.activity));
});

const definitions = computed(() => s.definitions);
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>智能体</h1>
        <p>{{ rows.length }} 个实例 · {{ definitions.length }} 个定义</p>
      </div>
      <div class="page__stats">
        <span class="chip chip-teal"
          ><span class="dot" />{{ store.counts.value.active_agents }} 活跃</span
        >
        <span v-if="s.crashed.length > 0" class="chip chip-amber">
          <AlertTriangle :size="12" />{{ s.crashed.length }} 停滞
        </span>
      </div>
    </header>

    <div class="grid">
      <button
        v-for="item in rows"
        :key="item.agent.agent_instance_id"
        class="agent"
        :class="{ 'agent--on': s.selectedAgentId === item.agent.agent_instance_id }"
        type="button"
        @click="store.selectAgent(item.agent.agent_instance_id)"
      >
        <div class="agent__top">
          <span class="avatar" :class="`avatar--${label.activityTone(item.agent.activity)}`">
            {{ item.agent.display_name.slice(0, 1) }}
          </span>
          <div class="agent__id">
            <h2 class="truncate">{{ item.agent.display_name }}</h2>
            <p class="truncate">
              {{ label.role(item.agent.role) }} · {{ shortId(item.agent.agent_instance_id) }}
            </p>
          </div>
          <span class="chip" :class="`chip-${label.activityTone(item.agent.activity)}`">
            <span class="dot" />{{ label.activity(item.agent.activity) }}
          </span>
        </div>

        <p class="agent__step truncate">
          {{ item.agent.current_step ?? item.row?.current_step ?? '无当前步骤' }}
        </p>

        <dl class="agent__facts">
          <div>
            <dt>区域</dt>
            <dd class="truncate">
              {{
                item.agent.region_id === null
                  ? '未进入区域'
                  : (store.regionById.value.get(item.agent.region_id)?.display_name ?? '—')
              }}
            </dd>
          </div>
          <div>
            <dt>任务</dt>
            <dd class="truncate">{{ item.agent.task_title ?? '—' }}</dd>
          </div>
          <div>
            <dt>最后进展</dt>
            <dd class="num">{{ ago(item.agent.last_progress_at, Date.now()) }}</dd>
          </div>
          <div>
            <dt>花费</dt>
            <dd class="num">{{ money(item.agent.spent_minor) }}</dd>
          </div>
        </dl>

        <div v-if="item.staleSeconds !== null" class="agent__warn">
          <Clock :size="12" />
          <span>心跳已停 {{ Math.round(item.staleSeconds / 3600) }} 小时</span>
        </div>
      </button>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2>定义</h2>
        <span class="chip">{{ definitions.length }}</span>
      </div>
      <div class="table">
        <div class="table__row table__row--head">
          <span>名称</span>
          <span>标识</span>
          <span>角色</span>
          <span>状态</span>
          <span class="num">版本</span>
        </div>
        <div v-for="def in definitions" :key="def.id" class="table__row">
          <span class="table__strong truncate"> <Bot :size="13" />{{ def.display_name }} </span>
          <span class="mono truncate">{{ def.slug }}</span>
          <span>{{ label.role(def.role) }}</span>
          <span>
            <span class="chip" :class="def.status === 'active' ? 'chip-teal' : ''">{{
              def.status
            }}</span>
          </span>
          <span class="num">v{{ def.current_version }}</span>
        </div>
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
  gap: var(--s-6);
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
.page__stats {
  display: flex;
  gap: var(--s-2);
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: var(--s-4);
}

.agent {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-4);
  text-align: left;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  border-radius: var(--r-3);
  transition:
    border-color var(--fast) var(--ease),
    transform var(--fast) var(--ease),
    background var(--fast) var(--ease);
}
.agent:hover {
  border-color: var(--line-3);
  background: var(--bg-3);
  transform: translateY(-2px);
}
.agent--on {
  border-color: var(--teal);
}

.agent__top {
  display: flex;
  align-items: center;
  gap: var(--s-3);
}
.agent__id {
  flex: 1;
  min-width: 0;
}
.agent__id h2 {
  font-size: var(--t-14);
  font-weight: 620;
}
.agent__id p {
  font-size: var(--t-11);
  color: var(--ink-4);
}

.avatar {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  font-size: var(--t-14);
  font-weight: 700;
  color: #ffffff;
  background: var(--ink-4);
  flex: none;
}
.avatar--teal {
  background: var(--teal);
}
.avatar--amber {
  background: var(--amber);
}
.avatar--rose {
  background: var(--rose);
}
.avatar--sky {
  background: var(--sky);
}

.agent__step {
  font-size: var(--t-13);
  color: var(--ink-2);
  min-height: 20px;
}

.agent__facts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--s-2) var(--s-4);
  padding-top: var(--s-3);
  border-top: 1px dashed var(--line-1);
}
.agent__facts dt {
  font-size: var(--t-11);
  color: var(--ink-4);
}
.agent__facts dd {
  margin: 0;
  font-size: var(--t-13);
  color: var(--ink-1);
}

.agent__warn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--r-2);
  background: var(--amber-dim);
  border: 1px solid var(--amber-line);
  color: var(--amber);
  font-size: var(--t-12);
  font-weight: 550;
}

.table {
  display: flex;
  flex-direction: column;
}
.table__row {
  display: grid;
  grid-template-columns: 1.4fr 1.4fr 1fr 0.8fr 0.5fr;
  gap: var(--s-4);
  align-items: center;
  padding: var(--s-3) var(--s-5);
  border-bottom: 1px solid var(--line-1);
  font-size: var(--t-13);
  color: var(--ink-2);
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
.table__strong {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--ink-1);
  font-weight: 550;
}

@media (max-width: 760px) {
  .page {
    padding: var(--s-4);
  }
  .table__row {
    grid-template-columns: 1fr 1fr;
  }
  .table__row--head {
    display: none;
  }
}
</style>
