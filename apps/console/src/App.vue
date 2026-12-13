<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';

import TopBar from './components/TopBar.vue';
import StatusBar from './components/StatusBar.vue';
import Inspector from './components/Inspector.vue';
import CommandPalette from './components/CommandPalette.vue';
import LoginView from './components/LoginView.vue';

import WorldView from './views/WorldView.vue';
import AgentsView from './views/AgentsView.vue';
import TasksView from './views/TasksView.vue';
import SchedulesView from './views/SchedulesView.vue';
import ApprovalsView from './views/ApprovalsView.vue';
import RegionsView from './views/RegionsView.vue';
import ModelsView from './views/ModelsView.vue';
import GovernanceView from './views/GovernanceView.vue';
import SystemView from './views/SystemView.vue';

import { store } from './store';

const s = store.state;
const booting = ref(true);
const confirmStop = ref(false);

const signedIn = computed(() => s.user !== null);

const active = computed(() => {
  switch (s.section) {
    case 'agents':
      return AgentsView;
    case 'tasks':
      return TasksView;
    case 'schedules':
      return SchedulesView;
    case 'approvals':
      return ApprovalsView;
    case 'regions':
      return RegionsView;
    case 'models':
      return ModelsView;
    case 'governance':
      return GovernanceView;
    case 'system':
      return SystemView;
    default:
      return WorldView;
  }
});

function onKey(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (s.commandOpen) store.closeCommand();
    else store.openCommand();
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onKey);
  await store.bootstrap();
  booting.value = false;
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
});

async function toggleStop(): Promise<void> {
  if (s.stop?.stopped === true) {
    await store.resumeWorld('resumed from console');
    return;
  }
  confirmStop.value = true;
}

async function reallyStop(): Promise<void> {
  confirmStop.value = false;
  await store.stopWorld('stopped from console');
}
</script>

<template>
  <div v-if="booting" class="boot">
    <div class="boot__mark" />
    <p>正在连接世界…</p>
  </div>

  <LoginView v-else-if="!signedIn" />

  <div v-else class="shell">
    <TopBar @toggle-stop="toggleStop" />

    <main class="shell__main">
      <component :is="active" />
      <Inspector />
    </main>

    <StatusBar />
    <CommandPalette />

    <Transition name="fade">
      <div v-if="confirmStop" class="scrim" @click.self="confirmStop = false">
        <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="stop-title">
          <h2 id="stop-title">全局停止</h2>
          <p>会挂起全部在场会话并拒绝新的开工。运行中的任务会停在当前步骤，不会被删除。</p>
          <div class="dialog__foot">
            <button class="btn btn-ghost" type="button" @click="confirmStop = false">取消</button>
            <button class="btn btn-danger" type="button" @click="reallyStop">确认停止</button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.boot {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--s-4);
  color: var(--ink-4);
  font-size: var(--t-13);
}
.boot__mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 2px solid var(--line-2);
  border-top-color: var(--teal);
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.shell__main {
  flex: 1;
  min-height: 0;
  display: flex;
  position: relative;
  overflow: hidden;
}

.scrim {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: var(--s-4);
  background: rgba(27, 31, 38, 0.32);
  backdrop-filter: blur(10px);
}

.dialog {
  width: 100%;
  max-width: 420px;
  padding: var(--s-6);
  background: var(--bg-2);
  border: 1px solid var(--line-2);
  border-radius: var(--r-4);
  box-shadow: var(--sh-3);
}
.dialog h2 {
  font-size: var(--t-18);
  font-weight: 650;
  margin-bottom: var(--s-2);
}
.dialog p {
  font-size: var(--t-13);
  color: var(--ink-2);
  line-height: 1.6;
}
.dialog__foot {
  display: flex;
  justify-content: flex-end;
  gap: var(--s-2);
  margin-top: var(--s-5);
}
</style>
