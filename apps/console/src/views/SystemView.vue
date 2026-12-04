<script setup lang="ts">
import { computed } from 'vue';
import { Activity, OctagonPause, Play, Server } from 'lucide-vue-next';

import { store } from '../store';
import { dateTime, label } from '../labels';

const s = store.state;

const stopped = computed(() => s.stop?.stopped ?? false);

const uptime = computed(() => {
  const started = s.health?.started_at;
  if (started === undefined) return '—';
  const seconds = (Date.now() - new Date(started).getTime()) / 1000;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
});

const regionStates = computed(() => Object.entries(s.metrics?.regions_by_state ?? {}));
const nodeStates = computed(() => Object.entries(s.metrics?.nodes ?? {}));
const taskStates = computed(() => Object.entries(s.metrics?.tasks_by_status ?? {}));
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>系统</h1>
        <p>服务健康、投影水位与全局停止</p>
      </div>
      <button
        class="btn"
        :class="stopped ? 'btn-primary' : 'btn-danger'"
        type="button"
        @click="
          store.go('system');
          stopped
            ? store.resumeWorld('resumed from console')
            : store.stopWorld('stopped from console');
        "
      >
        <Play v-if="stopped" :size="14" />
        <OctagonPause v-else :size="14" />
        <span>{{ stopped ? '恢复运行' : '全局停止' }}</span>
      </button>
    </header>

    <section v-if="stopped" class="stopped">
      <OctagonPause :size="18" />
      <div>
        <strong>世界处于全局停止</strong>
        <p>{{ s.stop?.reason ?? '无原因' }} · {{ dateTime(s.stop?.stoppedAt) }}</p>
      </div>
    </section>

    <div class="kpis">
      <div class="kpi">
        <span class="kpi__label">服务</span>
        <span class="kpi__value">
          <span class="chip" :class="s.health?.status === 'ok' ? 'chip-teal' : 'chip-rose'">
            <span class="dot" />{{ s.health?.status ?? '—' }}
          </span>
        </span>
        <span class="kpi__sub mono"
          >{{ s.health?.service ?? '—' }} v{{ s.health?.version ?? '—' }}</span
        >
      </div>
      <div class="kpi">
        <span class="kpi__label">运行时长</span>
        <span class="kpi__value num">{{ uptime }}</span>
        <span class="kpi__sub">启动于 {{ dateTime(s.health?.started_at) }}</span>
      </div>
      <div class="kpi">
        <span class="kpi__label">投影水位</span>
        <span class="kpi__value num">{{ s.view?.as_of_sequence ?? '—' }}</span>
        <span class="kpi__sub">生成于 {{ dateTime(s.view?.generated_at) }}</span>
      </div>
      <div class="kpi">
        <span class="kpi__label">连接</span>
        <span class="kpi__value">
          <span class="chip" :class="s.connection === 'live' ? 'chip-teal' : 'chip-amber'">
            <span class="dot" />{{ label.connection(s.connection) }}
          </span>
        </span>
        <span class="kpi__sub">WebSocket /ws</span>
      </div>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2><Server :size="14" /> 计数</h2>
        <span class="chip mono">{{ dateTime(s.metrics?.generated_at) }}</span>
      </div>
      <div class="rows">
        <div class="rows__group">
          <h3 class="eyebrow">区域状态</h3>
          <dl v-for="[state, n] in regionStates" :key="state" class="kv">
            <dt>{{ label.regionState(state) }}</dt>
            <dd class="num">{{ n }}</dd>
          </dl>
          <p v-if="regionStates.length === 0" class="none">无数据</p>
        </div>
        <div class="rows__group">
          <h3 class="eyebrow">任务状态</h3>
          <dl v-for="[state, n] in taskStates" :key="state" class="kv">
            <dt>{{ label.taskStatus(state) }}</dt>
            <dd class="num">{{ n }}</dd>
          </dl>
          <p v-if="taskStates.length === 0" class="none">无数据</p>
        </div>
        <div class="rows__group">
          <h3 class="eyebrow">节点</h3>
          <dl v-for="[state, n] in nodeStates" :key="state" class="kv">
            <dt>{{ state }}</dt>
            <dd class="num">{{ n }}</dd>
          </dl>
          <p v-if="nodeStates.length === 0" class="none">无数据</p>
        </div>
        <div class="rows__group">
          <h3 class="eyebrow">流水线</h3>
          <dl class="kv">
            <dt>待投递事件</dt>
            <dd class="num">{{ s.metrics?.outbox_pending ?? 0 }}</dd>
          </dl>
          <dl class="kv">
            <dt>未知工具结果</dt>
            <dd class="num" :class="{ 'warn-num': (s.metrics?.tool_operations_unknown ?? 0) > 0 }">
              {{ s.metrics?.tool_operations_unknown ?? 0 }}
            </dd>
          </dl>
          <dl class="kv">
            <dt>等待审批</dt>
            <dd class="num">{{ s.metrics?.approvals_waiting ?? 0 }}</dd>
          </dl>
          <dl class="kv">
            <dt>24h 过期审批</dt>
            <dd class="num">{{ s.metrics?.approvals_expired_24h ?? 0 }}</dd>
          </dl>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2><Activity :size="14" /> 权限</h2>
      </div>
      <div class="rows">
        <div class="rows__group">
          <dl class="kv">
            <dt>查看敏感详情</dt>
            <dd>{{ s.view?.permissions.can_view_sensitive_details ? '允许' : '拒绝' }}</dd>
          </dl>
          <dl class="kv">
            <dt>打开审批</dt>
            <dd>{{ s.view?.permissions.can_open_approval ? '允许' : '拒绝' }}</dd>
          </dl>
          <dl class="kv">
            <dt>可否开工</dt>
            <dd>{{ s.view?.permissions.is_stopped ? '否（已停止）' : '是' }}</dd>
          </dl>
        </div>
        <div class="rows__group">
          <dl class="kv">
            <dt>当前身份</dt>
            <dd class="mono">{{ s.user?.username ?? '—' }}</dd>
          </dl>
          <dl class="kv">
            <dt>角色</dt>
            <dd>{{ s.user?.role ?? '—' }}</dd>
          </dl>
          <dl class="kv">
            <dt>主体</dt>
            <dd class="mono">{{ s.view?.viewer_principal.slice(-8) ?? '—' }}</dd>
          </dl>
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

.stopped {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: var(--s-4) var(--s-5);
  border-radius: var(--r-3);
  background: var(--rose-dim);
  border: 1px solid var(--rose-line);
  color: var(--rose);
}
.stopped strong {
  display: block;
  font-size: var(--t-14);
}
.stopped p {
  font-size: var(--t-12);
  opacity: 0.85;
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: var(--s-4);
}
.kpi {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--s-5);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  border-radius: var(--r-3);
}
.kpi__label {
  font-size: var(--t-11);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-4);
  font-weight: 600;
}
.kpi__value {
  font-size: var(--t-22);
  font-weight: 680;
  letter-spacing: -0.02em;
  line-height: 1.2;
}
.kpi__sub {
  font-size: var(--t-12);
  color: var(--ink-3);
}

.rows {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 1px;
  background: var(--line-1);
}
.rows__group {
  padding: var(--s-5);
  background: var(--bg-2);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.rows__group h3 {
  margin-bottom: var(--s-2);
}
.none {
  font-size: var(--t-13);
  color: var(--ink-4);
}
.warn-num {
  color: var(--amber) !important;
}

.panel-head h2 {
  display: flex;
  align-items: center;
  gap: 6px;
}

@media (max-width: 760px) {
  .page {
    padding: var(--s-4);
  }
}
</style>
