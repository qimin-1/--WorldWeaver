<script setup lang="ts">
import { computed, ref } from 'vue';

import { ApiFailure, api } from '../api.js';
import { connectionLabel as zhConnection, humanError } from '../labels.js';
import { worldStore } from '../store.js';
import ProtoIcon from './ProtoIcon.vue';

const emit = defineEmits<{ fit: [] }>();

const state = worldStore.state;
const busy = ref(false);
const error = ref<string | null>(null);
const menuOpen = ref(false);

const counts = computed(() => state.view?.world.counts);
const stopped = computed(() => state.view?.permissions.is_stopped === true);
const connectionLabel = computed(() => zhConnection(state.connection));
const initial = computed(() =>
  (state.user?.display_name ?? state.user?.username ?? '织').slice(0, 1).toUpperCase(),
);
const approvals = computed(() => counts.value?.pending_approvals ?? 0);
const canOperate = computed(() => state.user?.role === 'owner' || state.user?.role === 'operator');
const canOpenApprovals = computed(
  () => canOperate.value && (state.view?.permissions.can_open_approval ?? true),
);

async function toggleStop(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    if (stopped.value) await api.resume('resumed from the 2.5D console');
    else await api.stop('stopped from the 2.5D console');
    await worldStore.refresh();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '控制操作失败') : '控制操作失败';
  } finally {
    busy.value = false;
  }
}

async function signOut(): Promise<void> {
  menuOpen.value = false;
  await worldStore.logout();
}

function toggleList(): void {
  menuOpen.value = false;
  worldStore.closePanels();
  worldStore.toggleListMode();
}

function open(
  panel: 'approvals' | 'work' | 'safety' | 'creator' | 'devices' | 'connections',
): void {
  menuOpen.value = false;
  if (panel === 'approvals') worldStore.toggleApprovals();
  else if (panel === 'work') worldStore.toggleWork();
  else if (panel === 'safety') worldStore.toggleSafety();
  else if (panel === 'creator') worldStore.toggleCreator();
  else if (panel === 'connections') worldStore.toggleConnections();
  else worldStore.toggleDevices();
}
</script>

<template>
  <header class="top">
    <div class="brand" aria-label="织界 World Harness">
      <span class="brand-mark" aria-hidden="true"> <i></i><i></i><i></i> </span>
      <span class="brand-copy">
        <strong>织界</strong>
        <small>WORLD HARNESS</small>
      </span>
    </div>

    <nav class="nav" aria-label="主导航">
      <button class="nav-item active" aria-current="page" @click="worldStore.closePanels()">
        <ProtoIcon name="world" :size="15" />
        <span>世界</span>
      </button>
      <button
        v-if="canOpenApprovals"
        class="nav-item"
        :class="{ attention: approvals > 0 }"
        :aria-label="`待审批，${approvals} 个`"
        @click="open('approvals')"
      >
        <ProtoIcon name="check" :size="15" />
        <span>审批</span>
        <b v-if="approvals > 0" class="badge">{{ approvals }}</b>
      </button>
      <button class="nav-item" @click="open('work')">
        <ProtoIcon name="briefcase" :size="15" />
        <span>工作</span>
      </button>
      <button class="nav-item" @click="open('safety')">
        <ProtoIcon name="shield" :size="15" />
        <span>安全</span>
      </button>
      <button class="nav-item" @click="open('connections')">
        <ProtoIcon name="tool" :size="15" />
        <span>接入</span>
      </button>
    </nav>

    <div class="right">
      <span class="live" :class="state.connection">
        <i aria-hidden="true"></i>
        <span>{{ connectionLabel }}</span>
        <b class="p-mono">#{{ state.view?.as_of_sequence ?? '—' }}</b>
      </span>

      <div class="stats" role="group" aria-label="世界计数">
        <span
          ><b>{{ counts?.regions ?? 0 }}</b> 区域</span
        >
        <span
          ><b>{{ counts?.active_agents ?? 0 }}</b> 智能体</span
        >
        <span
          ><b>{{ counts?.running_tasks ?? 0 }}</b> 任务</span
        >
        <span v-if="(counts?.result_unknown ?? 0) > 0" class="unknown">
          <b>{{ counts?.result_unknown }}</b> 未知
        </span>
      </div>

      <button
        class="icon-button"
        :aria-expanded="menuOpen"
        aria-label="更多功能"
        @click="menuOpen = !menuOpen"
      >
        <ProtoIcon name="layers" :size="16" />
      </button>

      <button
        v-if="canOperate"
        class="stop"
        :class="{ stopped }"
        :disabled="busy"
        :aria-pressed="stopped"
        :aria-label="stopped ? '恢复世界' : '暂停一切'"
        @click="toggleStop"
      >
        <ProtoIcon :name="stopped ? 'play' : 'pause'" :size="15" />
        <span>{{ stopped ? '恢复世界' : '暂停一切' }}</span>
      </button>

      <button
        class="avatar"
        :aria-label="`账户 ${state.user?.username}`"
        :aria-expanded="menuOpen"
        @click="menuOpen = !menuOpen"
      >
        {{ initial }}
      </button>
    </div>

    <div v-if="menuOpen" class="menu-scrim" @click="menuOpen = false"></div>
    <div v-if="menuOpen" class="more-menu" role="menu">
      <p class="menu-label">世界工具</p>
      <button v-if="canOperate" role="menuitem" @click="open('creator')">
        <ProtoIcon name="spark" :size="15" /> 创建区域
      </button>
      <button v-if="canOperate" role="menuitem" @click="open('devices')">
        <ProtoIcon name="building" :size="15" /> 设备与节点
      </button>
      <button role="menuitem" @click="emit('fit')">
        <ProtoIcon name="fit" :size="15" /> 适应世界
      </button>
      <button role="menuitem" @click="toggleList">
        <ProtoIcon :name="state.listMode ? 'world' : 'layers'" :size="15" />
        {{ state.listMode ? '地图视角' : '列表视角' }}
      </button>
      <button role="menuitem" @click="worldStore.toggleMotion()">
        <ProtoIcon name="pulse" :size="15" /> {{ state.reduceMotion ? '开启动画' : '减少动画' }}
      </button>
      <div class="menu-rule"></div>
      <button role="menuitem" class="menu-danger" @click="signOut">
        <ProtoIcon name="user" :size="15" /> 退出登录
      </button>
    </div>

    <p v-if="error" class="top-error" role="alert">{{ error }}</p>
  </header>
</template>

<style scoped>
.top {
  position: absolute;
  z-index: 20;
  inset: 0 0 auto;
  height: 64px;
  display: flex;
  align-items: center;
  gap: 20px;
  padding: 0 18px;
  background: linear-gradient(180deg, rgba(3, 11, 15, 0.96), rgba(3, 11, 15, 0.6) 72%, transparent);
  border-bottom: 1px solid rgba(139, 198, 203, 0.1);
  backdrop-filter: blur(14px);
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  color: inherit;
  text-decoration: none;
  min-width: 158px;
}

.brand-mark {
  position: relative;
  width: 22px;
  height: 24px;
  display: inline-block;
}

.brand-mark i {
  position: absolute;
  inset: 0;
  display: block;
  background: linear-gradient(145deg, var(--p-mint), var(--p-cyan));
  clip-path: polygon(50% 0, 100% 25%, 50% 50%, 0 25%);
  opacity: 0.95;
}

.brand-mark i:nth-child(2) {
  transform: translateY(8px);
  opacity: 0.55;
}

.brand-mark i:nth-child(3) {
  transform: translateY(16px);
  opacity: 0.28;
}

.brand-copy {
  display: grid;
  line-height: 1.1;
}

.brand-copy strong {
  font-size: 15px;
  letter-spacing: 0.08em;
}

.brand-copy small {
  margin-top: 4px;
  color: var(--p-faint);
  font-family: var(--p-mono);
  font-size: 8px;
  letter-spacing: 0.18em;
}

.nav {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border: 1px solid rgba(139, 198, 203, 0.12);
  border-radius: 10px;
  background: rgba(4, 16, 21, 0.52);
}

.nav-item {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--p-dim);
  font-size: 12px;
  transition:
    color 150ms ease,
    background 150ms ease;
}

.nav-item:hover {
  color: var(--p-text);
  background: rgba(85, 230, 176, 0.07);
}

.nav-item.active {
  color: var(--p-text);
  background: rgba(85, 230, 176, 0.1);
  box-shadow: inset 0 0 0 1px rgba(85, 230, 176, 0.14);
}

.nav-item.attention {
  color: var(--p-amber);
}

.badge {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-grid;
  place-items: center;
  border-radius: 999px;
  background: var(--p-amber);
  color: #221604;
  font-family: var(--p-mono);
  font-size: 9px;
}

.right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 12px;
}

.live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--p-faint);
  font-size: 10.5px;
  white-space: nowrap;
}

.live i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--p-faint);
}

.live.live i {
  background: var(--p-mint);
  box-shadow: 0 0 8px rgba(85, 230, 176, 0.7);
}

.live.reconnecting i,
.live.connecting i {
  background: var(--p-amber);
}

.live.offline i {
  background: var(--p-coral);
}

.live b {
  color: var(--p-dim);
  font-size: 9.5px;
  font-weight: 500;
}

.stats {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--p-faint);
  font-size: 10.5px;
  white-space: nowrap;
}

.stats b {
  color: var(--p-text);
  font-family: var(--p-mono);
  font-size: 11px;
  font-weight: 500;
}

.stats .unknown {
  color: var(--p-amber);
}

.icon-button,
.avatar {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  padding: 0;
  border-radius: 9px;
  border: 1px solid rgba(139, 198, 203, 0.18);
  background: rgba(5, 18, 23, 0.65);
  color: var(--p-dim);
}

.icon-button:hover,
.avatar:hover {
  color: var(--p-text);
  border-color: rgba(85, 230, 176, 0.4);
}

.avatar {
  border-radius: 50%;
  background: linear-gradient(145deg, rgba(85, 230, 176, 0.25), rgba(88, 200, 255, 0.16));
  color: var(--p-text);
  font-family: var(--p-mono);
  font-size: 11px;
}

.stop {
  height: 32px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid rgba(255, 122, 122, 0.34);
  background: rgba(38, 14, 17, 0.58);
  color: #ffb0b0;
  font-size: 11.5px;
  white-space: nowrap;
  transition:
    background 150ms ease,
    border-color 150ms ease;
}

.stop:hover:not(:disabled) {
  background: rgba(70, 20, 24, 0.78);
  border-color: rgba(255, 122, 122, 0.62);
}

.stop.stopped {
  border-color: rgba(85, 230, 176, 0.4);
  background: rgba(13, 44, 34, 0.7);
  color: var(--p-mint);
}

.menu-scrim {
  position: fixed;
  inset: 0;
  z-index: 29;
}

.more-menu {
  position: absolute;
  z-index: 30;
  right: 18px;
  top: 58px;
  width: 210px;
  padding: 8px;
  border: 1px solid rgba(139, 198, 203, 0.2);
  border-radius: 12px;
  background: rgba(6, 22, 28, 0.96);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(20px);
}

.menu-label {
  margin: 4px 8px 6px;
  color: var(--p-faint);
  font-family: var(--p-mono);
  font-size: 8.5px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.more-menu button,
.menu-link {
  width: 100%;
  height: 34px;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 0 9px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--p-dim);
  font-size: 12px;
  text-decoration: none;
  text-align: left;
}

.more-menu button:hover,
.menu-link:hover {
  background: rgba(85, 230, 176, 0.08);
  color: var(--p-text);
}

.menu-rule {
  height: 1px;
  margin: 6px 8px;
  background: rgba(139, 198, 203, 0.12);
}

.menu-danger {
  color: #ff9c9c !important;
}

.top-error {
  position: absolute;
  left: 50%;
  bottom: -30px;
  transform: translateX(-50%);
  margin: 0;
  padding: 5px 10px;
  border: 1px solid rgba(255, 122, 122, 0.35);
  border-radius: 7px;
  background: rgba(38, 14, 17, 0.92);
  color: #ffb0b0;
  font-size: 11px;
  white-space: nowrap;
}

@media (max-width: 1120px) {
  .stats span:nth-child(n + 3) {
    display: none;
  }
}

@media (max-width: 860px) {
  .top {
    gap: 10px;
    padding: 0 12px;
  }

  .brand {
    min-width: 0;
  }

  .brand-copy small {
    display: none;
  }

  .nav {
    order: 3;
    width: 100%;
    position: absolute;
    left: 12px;
    right: 12px;
    top: 66px;
    justify-content: space-between;
    background: rgba(4, 16, 21, 0.78);
  }

  .nav-item {
    flex: 1;
    justify-content: center;
    padding: 0 6px;
  }

  .stats,
  .live span {
    display: none;
  }

  .stop span {
    display: none;
  }

  .stop {
    width: 34px;
    justify-content: center;
    padding: 0;
  }
}
</style>
