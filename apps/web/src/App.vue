<script setup lang="ts">
/**
 * Root layout: top bar, world map, and a side panel that swaps between agent, task and approval
 * detail. Layout is a CSS grid so the map keeps its share of the window at any size, including a
 * phone in landscape.
 */
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure } from './api.js';
import { worldStore } from './store.js';
import AgentPanel from './components/AgentPanel.vue';
import ApprovalCenter from './components/ApprovalCenter.vue';
import CreatorPanel from './components/CreatorPanel.vue';
import DevicesPanel from './components/DevicesPanel.vue';
import LoginView from './components/LoginView.vue';
import RegionPanel from './components/RegionPanel.vue';
import SafetyPanel from './components/SafetyPanel.vue';
import TaskTimeline from './components/TaskTimeline.vue';
import TopBar from './components/TopBar.vue';
import WorkPanel from './components/WorkPanel.vue';
import WorldMap from './components/WorldMap.vue';

const state = worldStore.state;
const booting = ref(true);
/** Sign-in failures live here; the stale-data banner is derived from the connection state. */
const loginError = ref<string | null>(null);
const stale = ref(false);

const showPanel = computed(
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

// A dropped socket must be visible, not inferred from a frozen map. Once the world has been live,
// any later interruption raises the banner immediately; a slow first connection gets a grace
// period so a normal page load does not flash a warning.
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
  const signedIn = await worldStore.bootstrap();
  booting.value = false;
  if (!signedIn) return;

  setTimeout(() => {
    if (!everLive && (state.connection === 'reconnecting' || state.connection === 'offline')) {
      stale.value = true;
    }
  }, 6000);
});

async function handleLogin(username: string, password: string): Promise<void> {
  loginError.value = null;
  try {
    await worldStore.login(username, password);
  } catch (err) {
    loginError.value =
      err instanceof ApiFailure
        ? err.detail.message
        : 'Sign-in failed. Check the centre is running.';
  }
}
</script>

<template>
  <div class="shell">
    <TopBar v-if="state.user" />

    <div v-if="booting" class="booting">
      <div class="spinner" aria-hidden="true"></div>
      <p class="dim">Loading the world…</p>
    </div>

    <LoginView v-else-if="!state.user" :error="loginError" @submit="handleLogin" />

    <main v-else class="stage" :class="{ 'with-panel': showPanel }">
      <section class="map-wrap">
        <div v-if="stale" class="banner" role="status">
          <span class="dot" style="background: var(--warn)"></span>
          Live updates are disconnected — what you see may be out of date. It will reconnect on its
          own.
        </div>
        <WorldMap />
      </section>

      <aside v-if="showPanel" class="panel card scroll">
        <AgentPanel v-if="state.selectedAgentId" :agent-id="state.selectedAgentId" />
        <TaskTimeline v-else-if="state.selectedTaskId" :task-id="state.selectedTaskId" />
        <ApprovalCenter v-else-if="state.showApprovals" />
        <SafetyPanel v-else-if="state.showSafety" />
        <WorkPanel v-else-if="state.showWork" />
        <CreatorPanel v-else-if="state.showCreator" />
        <DevicesPanel v-else-if="state.showDevices" />
        <RegionPanel v-else-if="state.selectedRegionId" :region-id="state.selectedRegionId" />
      </aside>
    </main>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.booting {
  flex: 1;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 14px;
}

.spinner {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid var(--border-strong);
  border-top-color: var(--accent);
  animation: spin 900ms linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.stage {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr;
  gap: 14px;
  padding: 14px;
}

.stage.with-panel {
  grid-template-columns: minmax(0, 1fr) minmax(360px, 30vw);
}

.map-wrap {
  position: relative;
  min-height: 0;
  border-radius: var(--radius);
  overflow: hidden;
  border: 1px solid var(--border);
  background:
    radial-gradient(80% 60% at 50% 0%, rgba(76, 194, 255, 0.05), transparent 70%), var(--bg-sunken);
}

.banner {
  position: absolute;
  z-index: 5;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 999px;
  background: rgba(19, 28, 40, 0.95);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow);
  font-size: 12.5px;
  color: var(--text-dim);
}

.panel {
  min-height: 0;
  overflow-y: auto;
  padding: 0;
}

@media (max-width: 900px) {
  .stage.with-panel {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(0, 1fr) minmax(0, 45vh);
  }
}
</style>
