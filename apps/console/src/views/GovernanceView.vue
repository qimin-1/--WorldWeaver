<script setup lang="ts">
import { computed } from 'vue';
import { Scale, ShieldAlert } from 'lucide-vue-next';

import { store } from '../store';
import { label, money } from '../labels';

const s = store.state;

const SENS_ORDER = ['public', 'internal', 'private', 'sensitive', 'secret'] as const;

const sensitivity = computed(() => {
  const by = s.inventory?.by_sensitivity ?? {};
  const kinds = Object.keys(by);
  return kinds.map((kind) => {
    const row = by[kind] ?? {};
    const total = SENS_ORDER.reduce((sum, key) => sum + (row[key] ?? 0), 0);
    return {
      kind,
      total,
      cells: SENS_ORDER.map((key) => ({ key, value: row[key] ?? 0 })),
    };
  });
});

const counts = computed(() => Object.entries(s.inventory?.counts ?? {}));

const COUNT_LABEL: Record<string, string> = {
  agents: '智能体',
  regions: '区域',
  tasks: '任务',
  approvals: '审批',
  memories: '记忆',
  knowledge: '知识',
  artifacts: '产物',
  observations: '观察',
  events: '事件',
};

const window7 = computed(() => s.windowMetrics);

const SENS_COLOR: Record<string, string> = {
  public: 'var(--sky)',
  internal: 'var(--teal)',
  private: 'var(--amber)',
  sensitive: 'var(--rose)',
  secret: 'var(--violet)',
};
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>治理</h1>
        <p>数据清点、敏感度分布与最近七天的运行质量</p>
      </div>
      <span class="chip" :class="(s.metrics?.open_alerts ?? 0) > 0 ? 'chip-rose' : 'chip-teal'">
        <span class="dot" />{{ s.metrics?.open_alerts ?? 0 }} 未确认告警
      </span>
    </header>

    <div class="kpis">
      <div class="kpi">
        <span class="kpi__label">七天任务</span>
        <span class="kpi__value num">{{ window7?.tasks.total ?? 0 }}</span>
        <span class="kpi__sub">
          成功 {{ window7?.tasks.succeeded ?? 0 }} · 失败 {{ window7?.tasks.failed ?? 0 }} · 未知
          {{ window7?.tasks.result_unknown ?? 0 }}
        </span>
      </div>
      <div class="kpi">
        <span class="kpi__label">失败率</span>
        <span class="kpi__value num">{{ window7?.failure_rate ?? 0 }}%</span>
        <span class="kpi__sub"
          >重试 {{ window7?.retries ?? 0 }} 次 · 租约冲突 {{ window7?.lease_conflicts ?? 0 }}</span
        >
      </div>
      <div class="kpi">
        <span class="kpi__label">模型花费</span>
        <span class="kpi__value num">{{ money(window7?.spent_model_minor ?? 0) }}</span>
        <span class="kpi__sub">七天窗口</span>
      </div>
      <div class="kpi">
        <span class="kpi__label">事件总量</span>
        <span class="kpi__value num">{{ s.metrics?.events_total ?? 0 }}</span>
        <span class="kpi__sub"
          >待投递 {{ s.metrics?.outbox_pending ?? 0 }} · 未知工具结果
          {{ s.metrics?.tool_operations_unknown ?? 0 }}</span
        >
      </div>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2>数据清点</h2>
        <span class="chip">不含保险柜材料</span>
      </div>
      <div class="counts">
        <div v-for="[kind, value] in counts" :key="kind" class="count">
          <span class="count__n num">{{ value }}</span>
          <span class="count__k">{{ COUNT_LABEL[kind] ?? kind }}</span>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>敏感度分布</h2>
        <div class="legend">
          <span v-for="key in SENS_ORDER" :key="key" class="legend__item">
            <span class="legend__swatch" :style="{ background: SENS_COLOR[key] }" />
            {{ label.sensitivity(key) }}
          </span>
        </div>
      </div>
      <div class="sens">
        <div v-for="row in sensitivity" :key="row.kind" class="sens__row">
          <span class="sens__kind">{{ row.kind }}</span>
          <div class="sens__bar">
            <span
              v-for="cell in row.cells"
              :key="cell.key"
              class="sens__seg"
              :style="{
                flexGrow: cell.value,
                background: cell.value > 0 ? SENS_COLOR[cell.key] : 'transparent',
              }"
              :title="`${label.sensitivity(cell.key)}: ${cell.value}`"
            />
            <span v-if="row.total === 0" class="sens__none" />
          </div>
          <span class="sens__total num">{{ row.total }}</span>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>能力目录</h2>
        <span class="chip">{{ s.capabilities.length }} 项</span>
      </div>
      <div v-if="s.capabilities.length === 0" class="empty">
        <Scale :size="26" />
        <p>能力目录为空</p>
      </div>
      <div v-else class="table">
        <div class="table__row table__row--head">
          <span>能力</span>
          <span>风险</span>
          <span>审批</span>
          <span>租约</span>
          <span>副作用</span>
          <span class="num">超时</span>
        </div>
        <div v-for="cap in s.capabilities" :key="cap.capability_id" class="table__row">
          <span class="cell-name truncate">
            <span class="mono">{{ cap.name }}</span>
            <small>{{ cap.description }}</small>
          </span>
          <span>
            <span
              class="chip"
              :class="
                cap.risk === 'R3' || cap.risk === 'R4'
                  ? 'chip-rose'
                  : cap.risk === 'R2'
                    ? 'chip-amber'
                    : ''
              "
            >
              {{ cap.risk }}
            </span>
          </span>
          <span>
            <span class="chip" :class="cap.approval === 'human_required' ? 'chip-amber' : ''">
              {{ label.approvalMode(cap.approval) }}
            </span>
          </span>
          <span>{{ label.leaseMode(cap.lease_mode) }}</span>
          <span>
            <span class="chip" :class="cap.side_effects ? 'chip-amber' : 'chip-teal'">
              {{ cap.side_effects ? '有' : '只读' }}
            </span>
          </span>
          <span class="num">{{ cap.timeout_seconds }}s</span>
        </div>
      </div>
    </section>

    <section v-if="(s.crashed.length ?? 0) > 0" class="panel panel--warn">
      <div class="panel-head">
        <h2><ShieldAlert :size="14" /> 心跳异常</h2>
        <span class="chip chip-amber">{{ s.crashed.length }}</span>
      </div>
      <div class="table">
        <div v-for="item in s.crashed" :key="item.id" class="table__row table__row--two">
          <span class="cell-name truncate">
            {{ store.agentById.value.get(item.id)?.display_name ?? item.id }}
            <small class="mono">{{ item.status }}</small>
          </span>
          <span class="num">{{ Math.round(item.staleForSeconds / 3600) }} 小时无心跳</span>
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

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: var(--s-4);
}
.kpi {
  display: flex;
  flex-direction: column;
  gap: 4px;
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
  font-size: var(--t-36);
  font-weight: 680;
  letter-spacing: -0.03em;
  line-height: 1.1;
}
.kpi__sub {
  font-size: var(--t-12);
  color: var(--ink-3);
}

.counts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));
  gap: 1px;
  background: var(--line-1);
}
.count {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--s-4);
  background: var(--bg-2);
}
.count__n {
  font-size: var(--t-22);
  font-weight: 650;
}
.count__k {
  font-size: var(--t-11);
  color: var(--ink-4);
}

.legend {
  display: flex;
  gap: var(--s-3);
}
.legend__item {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--t-11);
  color: var(--ink-3);
}
.legend__swatch {
  width: 8px;
  height: 8px;
  border-radius: 2px;
}

.sens {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-5);
}
.sens__row {
  display: grid;
  grid-template-columns: 110px 1fr 56px;
  gap: var(--s-3);
  align-items: center;
}
.sens__kind {
  font-size: var(--t-13);
  color: var(--ink-2);
  text-transform: capitalize;
}
.sens__bar {
  display: flex;
  gap: 2px;
  height: 12px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--bg-3);
}
.sens__seg {
  min-width: 0;
  transition: flex-grow var(--mid) var(--ease);
}
.sens__none {
  flex: 1;
}
.sens__total {
  text-align: right;
  font-size: var(--t-13);
  color: var(--ink-1);
  font-weight: 600;
}

.panel--warn {
  border-color: var(--amber-line);
}
.panel--warn h2 {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--amber);
}

.table {
  display: flex;
  flex-direction: column;
}
.table__row {
  display: grid;
  grid-template-columns: 2.4fr 0.6fr 1fr 1fr 0.7fr 0.6fr;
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
.table__row--two {
  grid-template-columns: 1fr auto;
}
.table__row--head {
  font-size: var(--t-11);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-4);
  font-weight: 600;
}
.cell-name {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  color: var(--ink-1);
  font-weight: 550;
}
.cell-name small {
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
