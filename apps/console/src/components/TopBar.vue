<script setup lang="ts">
import { computed } from 'vue';
import {
  Globe,
  Bot,
  ListChecks,
  CalendarClock,
  ShieldCheck,
  LayoutGrid,
  Plug,
  Scale,
  Activity,
  OctagonPause,
  Play,
  Search,
  LogOut,
} from 'lucide-vue-next';

import { store, type Section } from '../store';
import { label } from '../labels';

const emit = defineEmits<{ (e: 'toggle-stop'): void }>();

const s = store.state;

const items = computed<
  { id: Section; name: string; icon: unknown; badge: number; badgeTone: string }[]
>(() => [
  { id: 'world', name: '世界', icon: Globe, badge: store.counts.value.regions, badgeTone: 'mute' },
  {
    id: 'agents',
    name: '智能体',
    icon: Bot,
    badge: store.counts.value.active_agents,
    badgeTone: 'teal',
  },
  {
    id: 'tasks',
    name: '任务',
    icon: ListChecks,
    badge: store.counts.value.running_tasks,
    badgeTone: 'teal',
  },
  {
    id: 'schedules',
    name: '定时',
    icon: CalendarClock,
    badge: s.scheduleRows.filter((item) => item.status === 'active').length,
    badgeTone: 'teal',
  },
  {
    id: 'approvals',
    name: '审批',
    icon: ShieldCheck,
    badge: store.counts.value.pending_approvals,
    badgeTone: 'amber',
  },
  {
    id: 'regions',
    name: '区域',
    icon: LayoutGrid,
    badge: store.occupiedRegions.value,
    badgeTone: 'mute',
  },
  { id: 'models', name: '接入', icon: Plug, badge: s.providers.length, badgeTone: 'mute' },
  {
    id: 'governance',
    name: '治理',
    icon: Scale,
    badge: s.metrics?.open_alerts ?? 0,
    badgeTone: 'rose',
  },
  { id: 'system', name: '系统', icon: Activity, badge: 0, badgeTone: 'mute' },
]);

const stopped = computed(() => s.stop?.stopped ?? false);

const connectionTone = computed(() =>
  s.connection === 'live' ? 'teal' : s.connection === 'offline' ? 'rose' : 'amber',
);

function pick(id: Section): void {
  store.go(id);
}
</script>

<template>
  <header class="topbar">
    <div class="topbar__brand">
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="8" fill="#1b1f26" />
        <path
          d="M7 22 16 8l9 14"
          stroke="#52d6c0"
          stroke-width="2.4"
          fill="none"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <circle cx="16" cy="8" r="2.6" fill="#52d6c0" />
      </svg>
      <span class="topbar__name">织界</span>
      <span class="topbar__sub mono">{{ s.health?.version ? `v${s.health.version}` : '' }}</span>
    </div>

    <nav class="topbar__nav" aria-label="主导航">
      <button
        v-for="item in items"
        :key="item.id"
        class="navbtn"
        :class="{ 'navbtn--on': s.section === item.id }"
        :aria-current="s.section === item.id ? 'page' : undefined"
        @click="pick(item.id)"
      >
        <component :is="item.icon" :size="15" />
        <span>{{ item.name }}</span>
        <span
          v-if="item.badge > 0"
          class="navbtn__badge"
          :class="`navbtn__badge--${item.badgeTone}`"
          >{{ item.badge }}</span
        >
      </button>
    </nav>

    <div class="topbar__right">
      <button class="searchbtn" type="button" @click="store.openCommand()">
        <Search :size="14" />
        <span>搜索区域、智能体、任务</span>
        <kbd>Ctrl K</kbd>
      </button>

      <span
        class="chip"
        :class="`chip-${connectionTone}`"
        :title="`事件序号 ${s.view?.as_of_sequence ?? '—'}`"
      >
        <span class="dot" />
        {{ label.connection(s.connection) }}
      </span>

      <button
        class="btn btn-sm"
        :class="stopped ? 'btn-primary' : 'btn-danger'"
        type="button"
        @click="emit('toggle-stop')"
      >
        <Play v-if="stopped" :size="13" />
        <OctagonPause v-else :size="13" />
        <span>{{ stopped ? '恢复运行' : '全局停止' }}</span>
      </button>

      <button
        class="btn btn-icon btn-sm btn-ghost"
        type="button"
        title="退出登录"
        @click="store.logout()"
      >
        <LogOut :size="15" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.topbar {
  height: var(--topbar);
  display: flex;
  align-items: center;
  gap: var(--s-4);
  padding: 0 var(--s-4);
  background: var(--bg-1);
  border-bottom: 1px solid var(--line-1);
  flex: none;
}

.topbar__brand {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex: none;
}
.topbar__brand svg {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--line-2);
}
.topbar__name {
  font-size: var(--t-16);
  font-weight: 680;
  letter-spacing: 0.06em;
}
.topbar__sub {
  font-size: var(--t-11);
  color: var(--ink-4);
}

.topbar__nav {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.topbar__nav::-webkit-scrollbar {
  display: none;
}

.navbtn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 var(--s-3);
  border-radius: var(--r-2);
  font-size: var(--t-13);
  font-weight: 550;
  color: var(--ink-3);
  white-space: nowrap;
  transition:
    color var(--fast) var(--ease),
    background var(--fast) var(--ease);
}
.navbtn:hover {
  color: var(--ink-1);
  background: var(--bg-3);
}
.navbtn--on {
  color: var(--ink-1);
  background: var(--bg-3);
  font-weight: 600;
}
.navbtn__badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--r-pill);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--t-11);
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  background: var(--bg-4);
  color: var(--ink-3);
}
.navbtn__badge--teal {
  background: var(--teal-dim);
  color: var(--teal);
}
.navbtn__badge--amber {
  background: var(--amber-dim);
  color: var(--amber);
}
.navbtn__badge--rose {
  background: var(--rose-dim);
  color: var(--rose);
}

.topbar__right {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex: none;
}

.searchbtn {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  height: 32px;
  padding: 0 var(--s-2) 0 var(--s-3);
  border-radius: var(--r-2);
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-4);
  font-size: var(--t-12);
  transition:
    border-color var(--fast) var(--ease),
    color var(--fast) var(--ease);
}
.searchbtn:hover {
  border-color: var(--line-3);
  color: var(--ink-2);
}
.searchbtn kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--bg-3);
  color: var(--ink-3);
  border: 1px solid var(--line-1);
}

@media (max-width: 1180px) {
  .searchbtn span {
    display: none;
  }
}

/* Below 900px the nav moves to its own row; the bar keeps brand, status and the stop control. */
@media (max-width: 900px) {
  .topbar {
    height: auto;
    flex-wrap: wrap;
    row-gap: var(--s-2);
    padding: var(--s-2) var(--s-3);
  }
  .topbar__name,
  .topbar__sub,
  .searchbtn {
    display: none;
  }
  .topbar__right {
    margin-left: auto;
  }
  .topbar__nav {
    order: 3;
    flex: 1 0 100%;
    border-top: 1px solid var(--line-1);
    padding-top: var(--s-2);
    /* The eight destinations do not fit a phone width; the row scrolls sideways and the fade on
       the right edge shows there is more. */
    -webkit-overflow-scrolling: touch;
    mask-image: linear-gradient(to right, #000 calc(100% - 28px), transparent);
  }
  .navbtn {
    flex: none;
  }
}
</style>
