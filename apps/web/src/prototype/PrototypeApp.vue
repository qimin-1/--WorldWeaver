<script setup lang="ts">
/**
 * Design-review shell. This is a second entry (`prototype.html`), not the production App.
 *
 * It keeps the production store, API client, WebSocket, permissions and stop control untouched;
 * only the stage, chrome and inspector are new. The formal home page is not replaced until the
 * design is approved.
 */
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure } from '../api.js';
import { humanError } from '../labels.js';
import { worldStore } from '../store.js';
import LoginView from '../components/LoginView.vue';
import InspectorDock from './InspectorDock.vue';
import PrototypeTopBar from './PrototypeTopBar.vue';
import WorldScene from './WorldScene.vue';

const state = worldStore.state;
const booting = ref(true);
const loginError = ref<string | null>(null);
const stale = ref(false);
const sceneRef = ref<InstanceType<typeof WorldScene> | null>(null);

const hasDock = computed(
  () =>
    state.selectedAgentId !== null ||
    state.selectedTaskId !== null ||
    state.showApprovals ||
    state.showSafety ||
    state.showWork ||
    state.showCreator ||
    state.showDevices ||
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
      <WorldScene ref="sceneRef" />
      <PrototypeTopBar @fit="fitWorld" />

      <div class="proto-flag" role="note">
        <span class="flag-dot" aria-hidden="true"></span>
        2.5D 首页设计原型
        <span class="flag-sep" aria-hidden="true"></span>
        正式场景待确认后替换
      </div>

      <div v-if="stale" class="stale" role="status">
        <span aria-hidden="true"></span>
        实时连接已断开，舞台保留最后一帧投影并自动重连。
      </div>

      <InspectorDock v-if="hasDock" @close="worldStore.closePanels()" />

      <div v-else class="map-hint">
        <span class="hint-line" aria-hidden="true"></span>
        拖拽平移 · 滚轮缩放 · 点击建筑或角色查看真实状态
        <span class="hint-line" aria-hidden="true"></span>
      </div>

      <div class="world-signature p-mono" aria-hidden="true">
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

.proto-flag {
  position: absolute;
  z-index: 6;
  left: 22px;
  top: 78px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 25px;
  padding: 0 10px;
  border: 1px solid rgba(139, 198, 203, 0.18);
  border-radius: 999px;
  background: rgba(4, 15, 19, 0.62);
  color: var(--p-dim);
  font-size: 10px;
  letter-spacing: 0.02em;
  backdrop-filter: blur(10px);
  pointer-events: none;
}

.flag-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--p-mint);
  box-shadow: 0 0 7px rgba(85, 230, 176, 0.8);
}

.flag-sep {
  width: 1px;
  height: 10px;
  background: rgba(139, 198, 203, 0.2);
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
  .proto-flag {
    left: 12px;
    top: 112px;
    font-size: 9px;
  }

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
