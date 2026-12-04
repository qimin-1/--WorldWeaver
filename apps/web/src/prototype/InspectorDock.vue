<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';

import { label } from '../labels.js';
import { worldStore } from '../store.js';
import AgentPanel from '../components/AgentPanel.vue';
import ApprovalCenter from '../components/ApprovalCenter.vue';
import CreatorPanel from '../components/CreatorPanel.vue';
import ConnectionsPanel from '../components/ConnectionsPanel.vue';
import DevicesPanel from '../components/DevicesPanel.vue';
import RegionPanel from '../components/RegionPanel.vue';
import SafetyPanel from '../components/SafetyPanel.vue';
import TaskTimeline from '../components/TaskTimeline.vue';
import WorkPanel from '../components/WorkPanel.vue';
import ProtoIcon from './ProtoIcon.vue';

const emit = defineEmits<{ close: [] }>();

const state = worldStore.state;

type Kind =
  | 'agent'
  | 'task'
  | 'region'
  | 'approvals'
  | 'safety'
  | 'work'
  | 'creator'
  | 'devices'
  | 'connections';

const kind = computed<Kind>(() => {
  if (state.selectedAgentId !== null) return 'agent';
  if (state.selectedTaskId !== null) return 'task';
  if (state.selectedRegionId !== null) return 'region';
  if (state.showApprovals) return 'approvals';
  if (state.showSafety) return 'safety';
  if (state.showWork) return 'work';
  if (state.showCreator) return 'creator';
  if (state.showConnections) return 'connections';
  return 'devices';
});

const objectKind = computed(
  () => kind.value === 'agent' || kind.value === 'task' || kind.value === 'region',
);

const agent = computed(
  () =>
    state.view?.world.agents.find((item) => item.agent_instance_id === state.selectedAgentId) ??
    null,
);
const region = computed(
  () => state.view?.world.regions.find((item) => item.region_id === state.selectedRegionId) ?? null,
);
const task = computed(
  () => state.view?.world.tasks.find((item) => item.task_id === state.selectedTaskId) ?? null,
);

const eyebrow = computed(() => {
  switch (kind.value) {
    case 'agent':
      return 'AGENT INSTANCE';
    case 'region':
      return 'REGION';
    case 'task':
      return 'TASK';
    case 'approvals':
      return 'APPROVALS';
    case 'safety':
      return 'SAFETY & RISK';
    case 'work':
      return 'WORK & OPTIMIZATION';
    case 'creator':
      return 'REGION CREATOR';
    case 'connections':
      return 'MODEL CONNECTIONS';
    default:
      return 'NODES & DEVICES';
  }
});

const title = computed(() => {
  if (kind.value === 'agent') return agent.value?.display_name ?? '智能体';
  if (kind.value === 'region') return region.value?.display_name ?? '区域';
  if (kind.value === 'task') return task.value?.title ?? '任务';
  if (kind.value === 'approvals') return '审批中心';
  if (kind.value === 'safety') return '安全与风险';
  if (kind.value === 'work') return '工作与优化';
  if (kind.value === 'creator') return '区域创造区';
  if (kind.value === 'connections') return '模型接入';
  return '节点与设备';
});

const subtitle = computed(() => {
  if (kind.value === 'agent' && agent.value !== null) {
    return `${label(agent.value.role)} · ${agent.value.current_step ?? '当前无步骤'}`;
  }
  if (kind.value === 'region' && region.value !== null) {
    return `${label(region.value.kind)} · ${region.value.worker_count} 执行 / ${region.value.observer_count} 观察`;
  }
  if (kind.value === 'task' && task.value !== null) {
    return `${label(task.value.status)} · 优先级 ${task.value.priority}`;
  }
  if (kind.value === 'approvals') {
    return `${state.view?.world.counts.pending_approvals ?? 0} 个待办`;
  }
  if (kind.value === 'devices') return '远程节点、手机与设备授权';
  if (kind.value === 'creator') return '蓝图、隔离测试与灰度发布';
  if (kind.value === 'connections') return '模型 API 与保险柜引用';
  if (kind.value === 'safety') return '全局停止、密钥与风险实验室';
  return '项目发现、复刻与审核优化';
});

const statusText = computed(() => {
  if (kind.value === 'agent' && agent.value !== null) return label(agent.value.activity);
  if (kind.value === 'region' && region.value !== null) return label(region.value.health);
  if (kind.value === 'task' && task.value !== null) return label(task.value.status);
  return null;
});

const statusTone = computed(() => {
  if (kind.value === 'agent' && agent.value !== null) {
    if (['failed', 'blocked'].includes(agent.value.activity)) return 'bad';
    if (['waiting_approval', 'result_unknown'].includes(agent.value.activity)) return 'warn';
    if (['executing', 'reasoning', 'verifying'].includes(agent.value.activity)) return 'live';
    return 'quiet';
  }
  if (kind.value === 'region' && region.value !== null) {
    if (region.value.health === 'healthy') return 'live';
    if (region.value.health === 'degraded') return 'warn';
    if (region.value.health === 'unhealthy') return 'bad';
    return 'quiet';
  }
  if (kind.value === 'task' && task.value !== null) {
    if (['failed', 'cancelled'].includes(task.value.status)) return 'bad';
    if (['result_unknown', 'awaiting_approval', 'blocked'].includes(task.value.status))
      return 'warn';
    if (['running', 'dispatching', 'verifying'].includes(task.value.status)) return 'live';
    return 'quiet';
  }
  return 'quiet';
});

function close(): void {
  emit('close');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close();
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <aside class="dock" :class="{ object: objectKind }" role="dialog" aria-label="对象详情">
    <header class="dock-head">
      <div class="dock-mark" :class="kind">
        <ProtoIcon
          :name="
            kind === 'agent'
              ? 'bot'
              : kind === 'region'
                ? 'building'
                : kind === 'task'
                  ? 'task'
                  : kind === 'approvals'
                    ? 'check'
                    : kind === 'safety'
                      ? 'shield'
                      : kind === 'work'
                        ? 'briefcase'
                        : kind === 'creator'
                          ? 'spark'
                          : kind === 'connections'
                            ? 'tool'
                            : 'layers'
          "
          :size="17"
        />
      </div>
      <div class="dock-title">
        <p class="p-mono eyebrow">{{ eyebrow }}</p>
        <h2>{{ title }}</h2>
        <p class="subtitle">{{ subtitle }}</p>
      </div>
      <div class="dock-tools">
        <span v-if="statusText" class="status" :class="statusTone">
          <i aria-hidden="true"></i>{{ statusText }}
        </span>
        <button class="close" aria-label="关闭详情" @click="close">
          <ProtoIcon name="close" :size="16" />
        </button>
      </div>
    </header>

    <div v-if="kind === 'agent' && agent" class="activity-strip">
      <div>
        <span class="strip-label">当前步骤</span>
        <strong>{{ agent.current_step ?? '等待下一步' }}</strong>
      </div>
      <button v-if="agent.task_id" class="strip-link" @click="worldStore.selectTask(agent.task_id)">
        <ProtoIcon name="task" :size="14" />
        {{ agent.task_title ?? '查看任务时间线' }}
        <ProtoIcon name="arrow" :size="12" />
      </button>
      <span v-else class="strip-empty">没有关联任务</span>
    </div>

    <div class="dock-body p-scroll">
      <AgentPanel
        v-if="kind === 'agent' && state.selectedAgentId"
        :agent-id="state.selectedAgentId"
      />
      <TaskTimeline
        v-else-if="kind === 'task' && state.selectedTaskId"
        :task-id="state.selectedTaskId"
      />
      <RegionPanel
        v-else-if="kind === 'region' && state.selectedRegionId"
        :region-id="state.selectedRegionId"
      />
      <ApprovalCenter v-else-if="kind === 'approvals'" />
      <SafetyPanel v-else-if="kind === 'safety'" />
      <WorkPanel v-else-if="kind === 'work'" />
      <CreatorPanel v-else-if="kind === 'creator'" />
      <ConnectionsPanel v-else-if="kind === 'connections'" />
      <DevicesPanel v-else-if="kind === 'devices'" />
    </div>
  </aside>
</template>

<style scoped>
.dock {
  position: absolute;
  z-index: 15;
  top: 78px;
  right: 18px;
  bottom: 18px;
  width: min(424px, calc(100vw - 36px));
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(139, 198, 203, 0.2);
  border-radius: 16px;
  background:
    linear-gradient(180deg, rgba(9, 27, 34, 0.98), rgba(4, 16, 21, 0.98)),
    radial-gradient(100% 20% at 50% 0%, rgba(85, 230, 176, 0.08), transparent);
  box-shadow:
    0 30px 90px rgba(0, 0, 0, 0.55),
    inset 0 1px 0 rgba(255, 255, 255, 0.04);
  backdrop-filter: blur(22px);
  overflow: hidden;
  animation: dock-in 220ms cubic-bezier(0.22, 0.7, 0.2, 1);
}

@keyframes dock-in {
  from {
    opacity: 0;
    transform: translateX(16px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

.dock-head {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  padding: 14px 14px 12px;
  border-bottom: 1px solid rgba(139, 198, 203, 0.12);
  background: linear-gradient(180deg, rgba(85, 230, 176, 0.04), transparent);
}

.dock-mark {
  width: 34px;
  height: 34px;
  flex: none;
  display: grid;
  place-items: center;
  border: 1px solid rgba(85, 230, 176, 0.25);
  border-radius: 9px;
  background: rgba(85, 230, 176, 0.08);
  color: var(--p-mint);
}

.dock-mark.task {
  border-color: rgba(88, 200, 255, 0.25);
  background: rgba(88, 200, 255, 0.08);
  color: var(--p-cyan);
}

.dock-mark.approvals,
.dock-mark.safety {
  border-color: rgba(245, 185, 92, 0.28);
  background: rgba(245, 185, 92, 0.08);
  color: var(--p-amber);
}

.dock-title {
  min-width: 0;
  flex: 1;
}

.eyebrow {
  margin: 0 0 3px;
  color: var(--p-faint);
  font-size: 8.5px;
  letter-spacing: 0.14em;
}

.dock-title h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.25;
}

.subtitle {
  margin: 4px 0 0;
  color: var(--p-dim);
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dock-tools {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-top: 2px;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border: 1px solid rgba(139, 198, 203, 0.18);
  border-radius: 999px;
  color: var(--p-dim);
  font-size: 9.5px;
  white-space: nowrap;
}

.status i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}

.status.live {
  color: var(--p-mint);
  border-color: rgba(85, 230, 176, 0.3);
  background: rgba(85, 230, 176, 0.07);
}

.status.warn {
  color: var(--p-amber);
  border-color: rgba(245, 185, 92, 0.3);
  background: rgba(245, 185, 92, 0.07);
}

.status.bad {
  color: var(--p-coral);
  border-color: rgba(255, 122, 122, 0.3);
  background: rgba(255, 122, 122, 0.07);
}

.close {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid rgba(139, 198, 203, 0.16);
  border-radius: 7px;
  background: rgba(5, 18, 23, 0.6);
  color: var(--p-dim);
}

.close:hover {
  color: var(--p-text);
  border-color: rgba(255, 122, 122, 0.4);
}

.activity-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 14px;
  border-bottom: 1px solid rgba(139, 198, 203, 0.1);
  background: rgba(85, 230, 176, 0.035);
}

.activity-strip > div {
  min-width: 0;
}

.strip-label {
  display: block;
  color: var(--p-faint);
  font-family: var(--p-mono);
  font-size: 8px;
  letter-spacing: 0.12em;
}

.activity-strip strong {
  display: block;
  margin-top: 2px;
  overflow: hidden;
  color: var(--p-text);
  font-size: 11px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.strip-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 54%;
  padding: 5px 7px;
  border: 1px solid rgba(88, 200, 255, 0.2);
  border-radius: 7px;
  background: rgba(88, 200, 255, 0.06);
  color: var(--p-cyan);
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.strip-link:hover {
  border-color: rgba(88, 200, 255, 0.45);
}

.strip-empty {
  color: var(--p-faint);
  font-size: 10.5px;
}

.dock-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: rgba(3, 14, 18, 0.42);
}

.dock-body :deep(.panel-body) {
  padding: 14px 16px 20px;
}

/* The dock header is the single identity header, but real controls must stay visible. */
.dock-body :deep(.panel-body > .head) {
  display: none;
}

.dock-body :deep(.panel-body > .head:has(.head-actions)) {
  display: flex;
  justify-content: flex-end;
  margin: -4px 0 8px;
}

.dock-body :deep(.panel-body > .head:has(.head-actions) > div:first-child) {
  display: none;
}

.dock-body :deep(.section-title) {
  color: var(--p-dim);
  font-size: 10px;
  letter-spacing: 0.08em;
}

.dock-body :deep(.chip) {
  border-color: rgba(139, 198, 203, 0.18);
  background: rgba(8, 24, 30, 0.55);
  color: var(--p-dim);
}

.dock-body :deep(.facts),
.dock-body :deep(.message) {
  background: rgba(9, 29, 36, 0.78);
  border-color: rgba(139, 198, 203, 0.16);
}

.dock-body :deep(.fact .v),
.dock-body :deep(.message .text) {
  color: var(--p-text);
}

.dock-body :deep(.fact .k),
.dock-body :deep(.message .kind) {
  color: var(--p-faint);
}

.dock-body :deep(.message.new_task) {
  border-left-color: var(--p-mint);
}

.dock-body :deep(button) {
  border-color: rgba(139, 198, 203, 0.2);
  background: rgba(10, 30, 37, 0.7);
  color: var(--p-dim);
}

.dock-body :deep(button:hover:not(:disabled)) {
  border-color: rgba(85, 230, 176, 0.4);
  color: var(--p-text);
}

.dock-body :deep(textarea),
.dock-body :deep(input),
.dock-body :deep(select) {
  border-color: rgba(139, 198, 203, 0.18);
  background: rgba(4, 15, 19, 0.7);
  color: var(--p-text);
}

@media (max-width: 760px) {
  .dock {
    top: auto;
    left: 10px;
    right: 10px;
    bottom: 10px;
    width: auto;
    max-height: min(72vh, 620px);
    border-radius: 16px;
  }

  .dock-head {
    padding: 12px 12px 10px;
  }

  .status {
    display: none;
  }
}
</style>
