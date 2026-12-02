<script setup lang="ts">
/**
 * Top bar: identity, global counters, the stop control, and the two view toggles.
 *
 * The stop control is always reachable and never blocked by an animation (§4.10). It is a plain
 * button that calls the API; the map cannot delay it.
 */
import { computed, ref } from 'vue';

import { ApiFailure, api } from '../api.js';
import { connectionLabel as zhConnection, humanError } from '../labels.js';
import { worldStore } from '../store.js';

const state = worldStore.state;
const busy = ref(false);
const error = ref<string | null>(null);

const counts = computed(() => state.view?.world.counts);
const stopped = computed(() => state.view?.permissions.is_stopped === true);

const connectionLabel = computed(() => zhConnection(state.connection));

async function toggleStop(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    if (stopped.value) await api.resume('resumed from the console');
    else await api.stop('stopped from the console');
    await worldStore.refresh();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '控制操作失败') : '控制操作失败';
  } finally {
    busy.value = false;
  }
}

async function signOut(): Promise<void> {
  await worldStore.logout();
}
</script>

<template>
  <header class="bar">
    <div class="brand">
      <span class="mark" aria-hidden="true"></span>
      <div>
        <h1>World Harness · 织界</h1>
        <p class="faint mono" style="font-size: 11px">
          事件序号 {{ state.view?.as_of_sequence ?? '—' }} · {{ connectionLabel }}
        </p>
      </div>
    </div>

    <div class="counters" role="group" aria-label="世界计数">
      <span class="chip"
        ><b class="mono">{{ counts?.regions ?? 0 }}</b> 个区域</span
      >
      <span class="chip"
        ><b class="mono">{{ counts?.active_agents ?? 0 }}</b> 个智能体</span
      >
      <span class="chip"
        ><b class="mono">{{ counts?.running_tasks ?? 0 }}</b> 个运行任务</span
      >
      <button
        class="chip as-button"
        :class="{ attention: (counts?.pending_approvals ?? 0) > 0 }"
        @click="worldStore.toggleApprovals()"
      >
        <b class="mono">{{ counts?.pending_approvals ?? 0 }}</b> 个待审批
      </button>
      <span v-if="(counts?.result_unknown ?? 0) > 0" class="chip warn">
        <b class="mono">{{ counts?.result_unknown }}</b> 个结果未知
      </span>
    </div>

    <div class="actions">
      <button
        class="ghost"
        :class="{ active: state.listMode }"
        @click="worldStore.toggleListMode()"
      >
        {{ state.listMode ? '地图视角' : '列表视角' }}
      </button>
      <button
        class="ghost"
        :class="{ active: state.showSafety }"
        @click="worldStore.toggleSafety()"
      >
        安全
      </button>
      <button class="ghost" :class="{ active: state.showWork }" @click="worldStore.toggleWork()">
        工作
      </button>
      <button
        class="ghost"
        :class="{ active: state.showCreator }"
        @click="worldStore.toggleCreator()"
      >
        创建
      </button>
      <button
        class="ghost"
        :class="{ active: state.showDevices }"
        @click="worldStore.toggleDevices()"
      >
        设备
      </button>
      <button
        class="ghost"
        :title="state.reduceMotion ? '开启动画' : '减少动画'"
        @click="worldStore.toggleMotion()"
      >
        {{ state.reduceMotion ? '动画已关' : '动画已开' }}
      </button>
      <button
        class="stop"
        :class="{ stopped }"
        :disabled="busy"
        :aria-pressed="stopped"
        @click="toggleStop"
      >
        <span
          class="dot"
          :style="{ background: stopped ? 'var(--danger)' : 'var(--accent)' }"
        ></span>
        {{ stopped ? '世界已暂停——恢复' : '暂停一切' }}
      </button>
      <span class="who dim">{{ state.user?.username }}</span>
      <button class="ghost" @click="signOut">退出登录</button>
    </div>

    <p v-if="error" class="err" role="alert">{{ error }}</p>
  </header>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  background: rgba(11, 15, 20, 0.85);
  backdrop-filter: blur(8px);
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.brand h1 {
  font-size: 14px;
  letter-spacing: 0.02em;
}

.mark {
  width: 10px;
  height: 22px;
  border-radius: 3px;
  background: linear-gradient(180deg, var(--info), var(--accent));
  box-shadow: 0 0 14px rgba(61, 220, 151, 0.4);
}

.counters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.counters b {
  color: var(--text);
  font-weight: 600;
}

.as-button {
  cursor: pointer;
}

.as-button.attention {
  border-color: #6b5320;
  color: var(--warn);
}

.chip.warn {
  border-color: #6b5320;
  color: var(--warn);
}

.actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ghost.active {
  color: var(--text);
  background: var(--panel-hover);
}

.stop {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 500;
}

.stop.stopped {
  border-color: #71222b;
  background: #2a1116;
  color: #ff97a1;
}

.who {
  font-size: 12.5px;
}

.err {
  flex-basis: 100%;
  margin: 0;
  color: var(--danger);
  font-size: 12.5px;
}

@media (max-width: 720px) {
  .bar {
    gap: 10px;
    padding: 8px 10px;
  }
  .counters {
    order: 3;
    width: 100%;
  }
  .actions {
    margin-left: 0;
    width: 100%;
    justify-content: space-between;
  }
}
</style>
