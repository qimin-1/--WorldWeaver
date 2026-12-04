<script setup lang="ts">
/**
 * World stage shell, shared by the production App and the design archive.
 *
 * It keeps the production store, API client, WebSocket, permissions and stop control untouched;
 * the approved 2.5D stage, chrome and inspector are the production home now.
 */
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure } from '../api.js';
import { humanError } from '../labels.js';
import { worldStore } from '../store.js';
import LoginView from '../components/LoginView.vue';
import TopBar from '../components/TopBar.vue';
import WorldMap from '../components/WorldMap.vue';
import InspectorDock from './InspectorDock.vue';

const state = worldStore.state;
const booting = ref(true);
const loginError = ref<string | null>(null);
const stale = ref(false);
const sceneRef = ref<InstanceType<typeof WorldMap> | null>(null);

const hasDock = computed(
  () =>
    state.selectedAgentId !== null ||
    state.selectedTaskId !== null ||
    state.showApprovals ||
    state.showSafety ||
    state.showWork ||
    state.showCreator ||
    state.showDevices ||
    state.showConnections ||
    state.selectedRegionId !== null,
);

let everLive = false;
watch(
  () => state.connection,
  (connection) => {
    if (connection === 'live') {
      everLive = true;
      stale.value = false;
    } else if (everLive) {
      stale.value = true;
    }
  },
  { immediate: true },
);

onMounted(async () => {
  await worldStore.bootstrap();
  booting.value = false;
});

async function handleLogin(username: string, password: string): Promise<void> {
  loginError.value = null;
  try {
    await worldStore.login(username, password);
  } catch (err) {
    loginError.value =
      err instanceof ApiFailure
        ? humanError(err, '登录失败，请检查服务是否在运行。')
        : '登录失败，请检查服务是否在运行。';
  }
}

function fitWorld(): void {
  sceneRef.value?.fitView();
}
</script>

<template>
  <div class="proto-root">
    <div v-if="booting" class="proto-boot">
      <span class="boot-mark" aria-hidden="true"><i></i><i></i><i></i></span>
      <p class="p-mono">CONNECTING TO WORLD PROJECTION</p>
      <h1>正在接入世界</h1>
    </div>

    <LoginView v-else-if="!state.user" :error="loginError" @submit="handleLogin" />

    <template v-else>
      <WorldMap ref="sceneRef" />
      <TopBar @fit="fitWorld" />

      <div v-if="stale" class="stale" role="status">
        <span aria-hidden="true"></span>
        实时连接已断开，舞台保留最后一帧投影并自动重连。
      </div>

      <div v-if="state.lastError" class="projection-error" role="alert">
        <span>{{ state.lastError }}；当前内容可能不是最新状态。</span>
        <button @click="worldStore.refresh()">重试</button>
      </div>

      <InspectorDock v-if="hasDock" @close="worldStore.closePanels()" />

      <div v-else-if="!state.listMode" class="map-hint">
        <span class="hint-line" aria-hidden="true"></span>
        拖拽平移 · 滚轮缩放 · 点击建筑或角色查看真实状态
        <span class="hint-line" aria-hidden="true"></span>
      </div>

      <div v-if="!state.listMode" class="world-signature p-mono" aria-hidden="true">
        {{ state.view?.viewer_principal ?? 'operator' }} · {{ state.view?.generated_at ?? '—' }}
      </div>
    </template>
  </div>
</template>

<style scoped>
.proto-boot {
  position: absolute;
  inset: 0;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 9px;
  text-align: center;
}

.boot-mark {
  position: relative;
  width: 48px;
  height: 52px;
  margin-bottom: 10px;
}

.boot-mark i {
  position: absolute;
  inset: 0;
  background: linear-gradient(145deg, var(--p-mint), var(--p-cyan));
  clip-path: polygon(50% 0, 100% 25%, 50% 50%, 0 25%);
  opacity: 0.95;
  animation: boot-float 2.4s ease-in-out infinite;
}

.boot-mark i:nth-child(2) {
  transform: translateY(16px);
  opacity: 0.45;
  animation-delay: 120ms;
}

.boot-mark i:nth-child(3) {
  transform: translateY(32px);
  opacity: 0.22;
  animation-delay: 240ms;
}

@keyframes boot-float {
  0%,
  100% {
    filter: brightness(0.9);
  }
  50% {
    filter: brightness(1.25);
  }
}

.proto-boot p {
  margin: 0;
  color: var(--p-mint);
  font-size: 9px;
  letter-spacing: 0.18em;
}

.proto-boot h1 {
  margin: 2px 0 0;
  font-size: 19px;
  font-weight: 500;
  letter-spacing: 0.02em;
}

.stale {
  position: absolute;
  z-index: 25;
  left: 50%;
  top: 76px;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border: 1px solid rgba(245, 185, 92, 0.35);
  border-radius: 8px;
  background: rgba(35, 27, 13, 0.92);
  color: var(--p-amber);
  font-size: 11px;
  white-space: nowrap;
  backdrop-filter: blur(12px);
}

.projection-error {
  position: absolute;
  z-index: 26;
  left: 50%;
  top: 118px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: calc(100vw - 32px);
  padding: 10px 14px;
  border: 1px solid rgba(240, 104, 104, 0.45);
  border-radius: 10px;
  background: rgba(43, 14, 18, 0.96);
  color: #ffb4b4;
  font-size: 12px;
}

.projection-error button {
  flex: none;
  padding: 4px 10px;
  border: 1px solid currentColor;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.stale span {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--p-amber);
}

.map-hint {
  position: absolute;
  z-index: 5;
  left: 50%;
  bottom: 26px;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 12px;
  color: var(--p-faint);
  font-size: 10.5px;
  letter-spacing: 0.02em;
  white-space: nowrap;
  pointer-events: none;
}

.hint-line {
  width: 28px;
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(139, 198, 203, 0.3));
}

.hint-line:last-child {
  transform: scaleX(-1);
}

.world-signature {
  position: absolute;
  z-index: 5;
  right: 24px;
  bottom: 66px;
  color: rgba(168, 216, 224, 0.28);
  font-size: 8px;
  letter-spacing: 0.08em;
  pointer-events: none;
}

@media (max-width: 760px) {
  .map-hint {
    display: none;
  }

  .world-signature {
    display: none;
  }

  .stale {
    top: 112px;
    width: calc(100vw - 24px);
    justify-content: center;
    white-space: normal;
    text-align: center;
  }
}
</style>
