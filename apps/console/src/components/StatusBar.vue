<script setup lang="ts">
import { computed } from 'vue';
import { OctagonPause, Play, CheckCircle2, AlertCircle, Info } from 'lucide-vue-next';

import { store } from '../store';
import { clockTime } from '../labels';

const s = store.state;

const stopped = computed(() => s.stop?.stopped ?? false);

const toastIcon = computed(() =>
  s.toast?.tone === 'ok' ? CheckCircle2 : s.toast?.tone === 'bad' ? AlertCircle : Info,
);
</script>

<template>
  <footer class="statusbar">
    <div class="statusbar__left">
      <span class="mono">事件 {{ s.view?.as_of_sequence ?? '—' }}</span>
      <span class="sep" />
      <span class="mono">{{ clockTime(s.view?.generated_at) }}</span>
      <span class="sep" />
      <span>{{ store.counts.value.regions }} 区域</span>
      <span class="sep" />
      <span>{{ store.counts.value.active_agents }} 智能体</span>
      <span class="sep" />
      <span>{{ store.counts.value.running_tasks }} 任务</span>
      <span class="sep" />
      <span :class="{ 'is-warn': store.counts.value.pending_approvals > 0 }">
        {{ store.counts.value.pending_approvals }} 审批
      </span>
      <template v-if="store.counts.value.result_unknown > 0">
        <span class="sep" />
        <span class="is-bad">{{ store.counts.value.result_unknown }} 结果未知</span>
      </template>
    </div>

    <div class="statusbar__right">
      <span v-if="s.lastError" class="is-bad truncate">{{ s.lastError }}</span>
      <button
        class="stopbtn"
        :class="stopped ? 'stopbtn--on' : ''"
        type="button"
        @click="
          stopped
            ? store.resumeWorld('resumed from console')
            : store.stopWorld('stopped from console')
        "
      >
        <Play v-if="stopped" :size="12" />
        <OctagonPause v-else :size="12" />
        <span>{{ stopped ? '已停止 · 点此恢复' : '运行中' }}</span>
      </button>
    </div>
  </footer>

  <Transition name="rise">
    <div
      v-if="s.toast"
      :key="s.toast.id"
      class="toast"
      :class="`toast--${s.toast.tone}`"
      role="status"
    >
      <component :is="toastIcon" :size="15" />
      <span>{{ s.toast.text }}</span>
    </div>
  </Transition>
</template>

<style scoped>
.statusbar {
  height: 30px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  padding: 0 var(--s-4);
  background: var(--bg-1);
  border-top: 1px solid var(--line-1);
  font-size: var(--t-11);
  color: var(--ink-4);
}

.statusbar__left,
.statusbar__right {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  min-width: 0;
}
.statusbar__left {
  overflow: hidden;
  white-space: nowrap;
}

.sep {
  width: 1px;
  height: 10px;
  background: var(--line-2);
}

.is-warn {
  color: var(--amber);
}
.is-bad {
  color: var(--rose);
}

.stopbtn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px;
  border-radius: var(--r-pill);
  font-size: var(--t-11);
  color: var(--teal);
  background: var(--teal-dim);
  border: 1px solid var(--teal-line);
}
.stopbtn--on {
  color: var(--rose);
  background: var(--rose-dim);
  border-color: var(--rose-line);
}

.toast {
  position: fixed;
  bottom: 44px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 70;
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  padding: var(--s-3) var(--s-4);
  border-radius: var(--r-3);
  background: var(--bg-3);
  border: 1px solid var(--line-2);
  box-shadow: var(--sh-2);
  font-size: var(--t-13);
  color: var(--ink-1);
  max-width: min(560px, calc(100vw - 32px));
}
.toast--ok {
  border-color: var(--teal-line);
  color: var(--teal);
}
.toast--bad {
  border-color: var(--rose-line);
  color: var(--rose);
}

@media (max-width: 760px) {
  .statusbar__left > span:nth-child(n + 4) {
    display: none;
  }
}
</style>
