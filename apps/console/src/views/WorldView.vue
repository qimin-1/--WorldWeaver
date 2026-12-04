<script setup lang="ts">
/**
 * The world stage, as a miniature city.
 *
 * The board owns the scene and the frame loop; this component feeds it real data and draws the
 * HUD over it. Most of what the old side panels did — region status, agent conversation, the
 * global stop — is now reachable by clicking the thing itself, the way a game does it. The
 * inspector drawer remains for the long-form detail that does not belong on the board.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  Bell,
  ChevronRight,
  Compass,
  Sun,
  Moon,
  Sunrise,
  Sunset,
  RotateCcw,
  Save,
  X,
} from 'lucide-vue-next';

import { store } from '../store';
import { label, money } from '../labels';
import { Board, BOARD, PLOT, type DistrictInput, type LayoutPoint } from '../three/board';
import type { AgentState } from '../three/agents';
import type { RegionWork } from '../three/workpanel';
import { TIME_ORDER, TIMES, VIEW_ORDER, VIEWS, type TimeKey, type ViewKey } from '../three/presets';

const s = store.state;

/**
 * How much of the board's half-span the existing city may occupy. The rest is the empty ring that
 * new regions grow into, and where the lake goes.
 */
const CITY_SHARE = 0.44;

const host = ref<HTMLDivElement | null>(null);
let board: Board | null = null;

const time = ref<TimeKey>('day');
const view = ref<ViewKey>('iso');
const glError = ref<string | null>(null);
const saving = ref(false);
const dirty = ref(false);

/**
 * The notice board floats over the map and starts folded away: the map is the point of the page,
 * and the red count on the tab already says there is something to read. It never opens by itself —
 * covering the city unasked is worse than making the user click.
 */
const boardOpen = ref(false);

/** The district whose in-world card is open. */
const cardId = ref<string | null>(null);

const layoutPoints = computed(() => {
  const saved = s.layout?.layout?.regions ?? [];
  const map = new Map<string, { x: number; y: number }>();
  for (const p of saved) map.set(p.region_id, { x: p.x, y: p.y });
  return map;
});

/**
 * Normalised 0..1 board coordinates for every region.
 *
 * The saved layout stores world units from the *old* board, where the regions were packed into a
 * 4×4 cluster about 1660 across with plots touching. The board is bigger now, so the cluster is
 * scaled up — enough that neighbouring plots stop overlapping, but not so far that it fills the
 * board: the city keeps a clear ring round it for regions that do not exist yet, and for the lake.
 *
 * A region with no saved position goes on the next free ring slot outside the city.
 */
const districts = computed<DistrictInput[]>(() => {
  const list = store.regions.value;
  if (list.length === 0) return [];
  const span = BOARD - PLOT * 1.1;
  const saved = list
    .map((r) => layoutPoints.value.get(r.region_id))
    .filter((p): p is { x: number; y: number } => p !== undefined);
  const reach = saved.reduce((m, p) => Math.max(m, Math.abs(p.x), Math.abs(p.y)), 0);
  // Old cluster: plots 400 apart on a 225 pitch. Scale until the pitch clears a plot plus a
  // street, then leave the outer ring of the board empty.
  const scale = reach > 1 ? Math.max(1, (span * CITY_SHARE) / reach) : 1;

  // Ring slots for regions that have never been placed, nearest first.
  const ringSlot = (n: number): { nx: number; ny: number } => {
    const cols = Math.ceil(Math.sqrt(list.length)) + 2;
    const cell = 1 / cols;
    const ring = Math.floor(n / cols);
    const along = (n % cols) + 0.5;
    const edge = 0.5 - cell * 0.5 - ring * cell;
    const t = along / cols;
    switch (ring % 4) {
      case 0:
        return { nx: 0.5 - edge, ny: 0.5 - edge + t * edge * 2 };
      case 1:
        return { nx: 0.5 - edge + t * edge * 2, ny: 0.5 + edge };
      case 2:
        return { nx: 0.5 + edge, ny: 0.5 + edge - t * edge * 2 };
      default:
        return { nx: 0.5 + edge - t * edge * 2, ny: 0.5 - edge };
    }
  };

  let placed = 0;
  return list.map((region) => {
    const point = layoutPoints.value.get(region.region_id);
    const people = store.agentsByRegion.value.get(region.region_id) ?? [];
    let nx: number;
    let ny: number;
    if (point !== undefined) {
      nx = 0.5 + (point.x * scale) / span;
      ny = 0.5 + (point.y * scale) / span;
    } else {
      const s = ringSlot(placed);
      placed += 1;
      nx = s.nx;
      ny = s.ny;
    }
    return {
      id: region.region_id,
      slug: region.slug,
      name: region.display_name,
      kind: region.kind,
      state: region.state,
      health: region.health,
      runningTasks: region.running_tasks,
      pendingApprovals: region.pending_approvals,
      workers: people.length,
      nx: Math.min(0.97, Math.max(0.03, nx)),
      ny: Math.min(0.97, Math.max(0.03, ny)),
    };
  });
});

const agentStates = computed<AgentState[]>(() =>
  store.agents.value.map((a) => {
    const crashed = s.crashed.find((c) => c.id === a.agent_instance_id);
    return {
      id: a.agent_instance_id,
      name: a.display_name,
      activity: a.activity,
      stalled: a.possibly_stalled,
      districtId: a.region_id,
      staleSeconds: crashed?.staleForSeconds ?? null,
      step: a.current_step,
    };
  }),
);

/** Activity rank, so the strongest thing in a region decides its panel's tool and colour. */
const ACTIVITY_RANK: Record<string, number> = {
  executing: 9,
  reasoning: 8,
  verifying: 7,
  waiting_tool: 6,
  waiting_approval: 5,
  queued: 4,
  blocked: 3,
  failed: 3,
  result_unknown: 3,
  idle: 2,
  paused: 1,
  sleeping: 0,
  offline: 0,
};

/**
 * What each region is doing, for the rooftop work panels.
 *
 * Built only from what the server reports: an agent's current step, the task it is on, and the
 * messages in its stream. A region with no agents has nothing to show and gets no panel.
 */
const regionWork = computed<RegionWork[]>(() =>
  store.regions.value.map((region) => {
    const people = store.agentsByRegion.value.get(region.region_id) ?? [];
    const lines: string[] = [];
    let top = '';
    let busy = false;
    let waiting = false;
    let stalled = false;
    for (const a of people) {
      if (ACTIVITY_RANK[a.activity] ?? 0) {
        if ((ACTIVITY_RANK[a.activity] ?? 0) > (ACTIVITY_RANK[top] ?? -1)) top = a.activity;
      }
      if (a.activity === 'executing' || a.activity === 'reasoning' || a.activity === 'verifying')
        busy = true;
      if (a.activity === 'waiting_approval' || a.activity === 'waiting_tool') waiting = true;
      if (a.possibly_stalled) stalled = true;
      if (a.task_title !== null && a.task_title.length > 0)
        lines.push(`${a.display_name} · ${a.task_title}`);
      if (a.current_step !== null && a.current_step.length > 0) lines.push(a.current_step);
      for (const m of s.agentMessages[a.agent_instance_id] ?? []) lines.push(m);
      // An agent that is working but has nothing to say still gets a line, so its region shows a
      // panel rather than looking dead. The activity is the server's word, not an invention.
      if (lines.length === 0) lines.push(`${a.display_name} · ${label.activity(a.activity)}`);
    }
    if (region.running_tasks > 0 && !busy) busy = true;
    return {
      regionId: region.region_id,
      lines,
      activity: top === '' ? 'idle' : top,
      busy,
      waiting,
      stalled,
    };
  }),
);

const stalled = computed(() => store.agents.value.filter((a) => a.possibly_stalled));
const degradedCount = computed(
  () => store.regions.value.filter((r) => r.health === 'degraded').length,
);

/** The card shown when a district is clicked on the board. */
const card = computed(() => {
  if (cardId.value === null) return null;
  const region = store.regionById.value.get(cardId.value);
  if (region === undefined) return null;
  const template = store.templateById.value.get(region.slug) ?? null;
  const people = store.agentsByRegion.value.get(region.region_id) ?? [];
  return { region, template, people };
});

const attention = computed(() => {
  const rows: { key: string; tone: string; text: string; hint: string; go: () => void }[] = [];
  for (const agent of stalled.value) {
    rows.push({
      key: `stall-${agent.agent_instance_id}`,
      tone: 'amber',
      text: `${agent.display_name} 停滞`,
      hint: agent.current_step ?? '无进展上报',
      go: () => void store.selectAgent(agent.agent_instance_id),
    });
  }
  for (const task of store.tasks.value.filter((t) => t.status === 'failed')) {
    rows.push({
      key: `fail-${task.task_id}`,
      tone: 'rose',
      text: `${task.title} 失败`,
      hint: label.taskStatus(task.status),
      go: () => void store.selectTask(task.task_id),
    });
  }
  for (const region of store.regions.value.filter((r) => r.health === 'unhealthy')) {
    rows.push({
      key: `health-${region.region_id}`,
      tone: 'rose',
      text: `${region.display_name} 异常`,
      hint: label.health(region.health),
      go: () => openCard(region.region_id),
    });
  }
  if ((s.stop?.stopped ?? false) === true) {
    rows.push({
      key: 'stopped',
      tone: 'rose',
      text: '世界已全局停止',
      hint: s.stop?.reason ?? '',
      go: () => store.go('system'),
    });
  }
  return rows;
});

const timeIcon = (key: TimeKey): unknown =>
  key === 'day' ? Sun : key === 'sunset' ? Sunset : key === 'dusk' ? Sunrise : Moon;

function pickTime(key: TimeKey): void {
  time.value = key;
  board?.setTime(key);
}

function pickView(key: ViewKey): void {
  view.value = key;
  board?.setView(key);
}

function openCard(id: string): void {
  cardId.value = id;
  board?.select(id);
}

function closeCard(): void {
  cardId.value = null;
  board?.select(null);
}

function openInspector(id: string): void {
  void store.selectRegion(id);
}

async function saveLayout(): Promise<void> {
  if (board === null || saving.value) return;
  saving.value = true;
  const points = board.layout();
  // `districts` scales the saved layout up to the bigger board; saving has to divide that back out,
  // or every save would shrink the city a little further towards the centre.
  const span = BOARD - PLOT * 1.1;
  const saved = store.regions.value
    .map((r) => layoutPoints.value.get(r.region_id))
    .filter((p): p is { x: number; y: number } => p !== undefined);
  const reach = saved.reduce((m, p) => Math.max(m, Math.abs(p.x), Math.abs(p.y)), 0);
  const scale = reach > 1 ? Math.max(1, (span * CITY_SHARE) / reach) : 1;
  await store.saveLayout(
    points.map((p) => ({
      region_id: p.region_id,
      x: (p.x * span) / scale,
      y: (p.y * span) / scale,
    })),
    { zoom: 1, center_x: 0, center_y: 0 },
  );
  board.clearLayoutDirty();
  dirty.value = false;
  saving.value = false;
}

onMounted(() => {
  const el = host.value;
  if (el === null) return;
  try {
    board = new Board(el, {
      onPick: (id) => {
        if (id === null) {
          closeCard();
          store.closeSelection();
          return;
        }
        const isAgent = store.agents.value.some((a) => a.agent_instance_id === id);
        if (isAgent) {
          void store.selectAgent(id);
          return;
        }
        openCard(id);
      },
      onHover: () => undefined,
      onLayoutChange: (points: LayoutPoint[]) => {
        dirty.value = points.length > 0;
      },
    });
    board.setDistricts(districts.value);
    board.setAgents(agentStates.value);
    board.setWork(regionWork.value);
    if (import.meta.env.DEV) {
      (window as unknown as { __board?: Board }).__board = board;
    }
  } catch (err) {
    glError.value = err instanceof Error ? err.message : 'WebGL 不可用';
  }
});

watch(districts, (next) => board?.setDistricts(next));
watch(agentStates, (next) => board?.setAgents(next));
watch(regionWork, (next) => board?.setWork(next));

onBeforeUnmount(() => {
  board?.dispose();
  board = null;
});
</script>

<template>
  <div class="world">
    <div class="stage">
      <div ref="host" class="canvas" />

      <p v-if="glError" class="glerror">3D 沙盘无法启动：{{ glError }}</p>

      <!--
        The notice board floats over the map instead of occupying a column of its own. A permanent
        side rail took a quarter of the screen for a list that is empty most of the time; this can
        be folded away to a single chip, and it opens on its own when something needs attention.
      -->
      <div class="board" :class="{ 'board--open': boardOpen }">
        <button
          class="board__tab"
          type="button"
          :aria-expanded="boardOpen"
          aria-label="公告面板"
          @click="boardOpen = !boardOpen"
        >
          <Bell :size="14" />
          <span class="board__tabtext">公告</span>
          <span v-if="attention.length > 0" class="board__count">{{ attention.length }}</span>
          <ChevronRight
            :size="13"
            class="board__chev"
            :class="{ 'board__chev--open': boardOpen }"
          />
        </button>

        <div v-if="boardOpen" class="board__body">
          <section class="rail__block">
            <h3 class="eyebrow">需要注意</h3>
            <p v-if="attention.length === 0" class="rail__quiet">没有待处理事项</p>
            <ul v-else class="attn">
              <li v-for="row in attention" :key="row.key">
                <button class="attn__row" type="button" @click="row.go()">
                  <span class="attn__dot" :class="`attn__dot--${row.tone}`" />
                  <span class="attn__body">
                    <span class="attn__text truncate">{{ row.text }}</span>
                    <span class="attn__hint truncate">{{ row.hint }}</span>
                  </span>
                </button>
              </li>
            </ul>
          </section>

          <section class="rail__block">
            <h3 class="eyebrow">世界概况</h3>
            <dl class="stats">
              <div class="stat">
                <dt>区域</dt>
                <dd class="num">{{ store.counts.value.regions }}</dd>
              </div>
              <div class="stat">
                <dt>有人的区域</dt>
                <dd class="num">{{ store.occupiedRegions.value }}</dd>
              </div>
              <div class="stat">
                <dt>活跃智能体</dt>
                <dd class="num">{{ store.counts.value.active_agents }}</dd>
              </div>
              <div class="stat">
                <dt>运行中任务</dt>
                <dd class="num">{{ store.counts.value.running_tasks }}</dd>
              </div>
              <div class="stat">
                <dt>降级区域</dt>
                <dd class="num" :class="{ 'stat--warn': degradedCount > 0 }">
                  {{ degradedCount }}
                </dd>
              </div>
              <div class="stat">
                <dt>24h 模型花费</dt>
                <dd class="num">{{ money(s.metrics?.model_spend_24h_minor ?? 0) }}</dd>
              </div>
            </dl>
          </section>

          <section class="rail__block rail__block--last">
            <h3 class="eyebrow">能力目录</h3>
            <p class="rail__note">
              <span class="num">{{ s.capabilities.length }}</span> 项已注册
            </p>
            <ul class="caps">
              <li v-for="cap in s.capabilities.slice(0, 6)" :key="cap.capability_id">
                <span class="caps__name truncate mono">{{ cap.name }}</span>
                <span class="caps__risk" :class="`caps__risk--${cap.risk}`">{{ cap.risk }}</span>
              </li>
            </ul>
          </section>
        </div>
      </div>

      <!-- in-world card for the clicked district -->
      <Transition name="rise">
        <div v-if="card" class="card" role="dialog" aria-label="区域卡片">
          <header class="card__head">
            <div>
              <h2>{{ card.region.display_name }}</h2>
              <p class="mono">{{ card.region.slug }}</p>
            </div>
            <button
              class="btn btn-icon btn-sm btn-ghost"
              type="button"
              aria-label="关闭"
              @click="closeCard()"
            >
              <X :size="15" />
            </button>
          </header>

          <div class="card__chips">
            <span class="chip" :class="`chip-${label.healthTone(card.region.health)}`">
              <span class="dot" />{{ label.health(card.region.health) }}
            </span>
            <span class="chip" :class="card.region.state === 'active' ? 'chip-teal' : ''">
              {{ label.regionState(card.region.state) }}
            </span>
            <span class="chip">{{ label.regionKind(card.region.kind) }}</span>
          </div>

          <dl class="card__facts">
            <div>
              <dt>在场</dt>
              <dd class="num">{{ card.people.length }}</dd>
            </div>
            <div>
              <dt>任务</dt>
              <dd class="num">{{ card.region.running_tasks }}</dd>
            </div>
            <div>
              <dt>待审批</dt>
              <dd class="num">{{ card.region.pending_approvals }}</dd>
            </div>
          </dl>

          <ul v-if="card.people.length > 0" class="card__people">
            <li v-for="person in card.people" :key="person.agent_instance_id">
              <button type="button" @click="store.selectAgent(person.agent_instance_id)">
                <span
                  class="person__dot"
                  :class="`person__dot--${label.activityTone(person.activity)}`"
                />
                <span class="truncate">{{ person.display_name }}</span>
                <span class="person__state">{{ label.activity(person.activity) }}</span>
              </button>
            </li>
          </ul>

          <p v-if="card.template" class="card__objective">{{ card.template.objective }}</p>

          <footer class="card__foot">
            <button class="btn btn-sm" type="button" @click="openInspector(card.region.region_id)">
              完整详情
            </button>
          </footer>
        </div>
      </Transition>

      <!-- time of day -->
      <div class="hud hud--tl">
        <div class="seg" role="group" aria-label="时间">
          <button
            v-for="key in TIME_ORDER"
            :key="key"
            class="seg__btn"
            :class="{ 'seg__btn--on': time === key }"
            type="button"
            @click="pickTime(key)"
          >
            <component :is="timeIcon(key)" :size="14" />
            <span>{{ TIMES[key].name }}</span>
          </button>
        </div>
        <span class="chip" :class="dirty ? 'chip-amber' : 'chip-teal'">
          <span class="dot" />布局 v{{ s.layout?.layout_version ?? 0
          }}{{ dirty ? ' · 未保存' : '' }}
        </span>
      </div>

      <!-- camera -->
      <div class="hud hud--bc">
        <span class="hud__label"> <Compass :size="13" />视角 </span>
        <div class="seg" role="group" aria-label="视角">
          <button
            v-for="key in VIEW_ORDER"
            :key="key"
            class="seg__btn"
            :class="{ 'seg__btn--on': view === key }"
            type="button"
            @click="pickView(key)"
          >
            {{ VIEWS[key].name }}
          </button>
        </div>
        <button
          class="btn btn-icon btn-sm"
          type="button"
          title="复位视角"
          @click="board?.resetView()"
        >
          <RotateCcw :size="14" />
        </button>
        <button
          class="btn btn-sm"
          :class="dirty ? 'btn-primary' : ''"
          type="button"
          :disabled="!dirty || saving"
          @click="saveLayout()"
        >
          <Save :size="13" /><span>{{ saving ? '保存中' : '保存布局' }}</span>
        </button>
      </div>

      <div v-if="stalled.length > 0" class="hud hud--bl">
        <span class="chip chip-amber">
          <AlertTriangle :size="12" />
          {{ stalled.length }} 个智能体长时间无进展
        </span>
      </div>

      <div class="hud hud--br">
        <span class="hint"
          >左键拖动旋转 · 右键/Shift 拖动平移 · 滚轮缩放 · Alt 拖动地块移动 · 点击查看</span
        >
      </div>
    </div>
  </div>
</template>

<style scoped>
.world {
  flex: 1;
  min-height: 0;
  /* The stage is the only child now that the rail floats, so it must fill rather than sit in a
     grid cell. Without an explicit height the absolutely-positioned canvas has nothing to size
     against and the HUD ends up outside the page. */
  display: flex;
  flex-direction: column;
}

/* ---- floating notice board ---- */

.board {
  position: absolute;
  top: calc(var(--s-4) + 44px);
  left: var(--s-4);
  z-index: 11;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--s-2);
  max-height: calc(100% - var(--s-4) * 2 - 110px);
  pointer-events: none;
}
.board > * {
  pointer-events: auto;
}
.board__tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid var(--line-1);
  backdrop-filter: blur(18px) saturate(1.6);
  box-shadow: var(--sh-2);
  font-size: var(--t-12);
  font-weight: 560;
  color: var(--ink-2);
}
.board__tab:hover {
  color: var(--ink-1);
}
.board__count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--rose);
  color: #ffffff;
  font-size: var(--t-11);
  font-weight: 650;
  display: inline-grid;
  place-items: center;
}
.board__chev {
  color: var(--ink-4);
  transition: transform var(--fast) var(--ease);
}
.board__chev--open {
  transform: rotate(90deg);
}
.board__body {
  width: 248px;
  overflow-y: auto;
  border-radius: var(--r-4);
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid var(--line-1);
  backdrop-filter: blur(18px) saturate(1.6);
  box-shadow: var(--sh-3);
  display: flex;
  flex-direction: column;
}

.rail__block {
  padding: var(--s-4) var(--s-4) var(--s-5);
  border-bottom: 1px solid var(--line-1);
}
.rail__block--last {
  border-bottom: 0;
}
.rail__block h3 {
  margin-bottom: var(--s-3);
}
.rail__quiet,
.rail__note {
  font-size: var(--t-13);
  color: var(--ink-4);
}

.attn {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.attn__row {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  padding: 7px var(--s-2);
  border-radius: var(--r-2);
  text-align: left;
  transition: background var(--fast) var(--ease);
}
.attn__row:hover {
  background: var(--bg-3);
}
.attn__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-top: 6px;
  flex: none;
  background: var(--ink-4);
}
.attn__dot--amber {
  background: var(--amber);
}
.attn__dot--rose {
  background: var(--rose);
}
.attn__body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.attn__text {
  font-size: var(--t-13);
  color: var(--ink-1);
}
.attn__hint {
  font-size: var(--t-12);
  color: var(--ink-4);
}

.stats {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.stat {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 5px 0;
  font-size: var(--t-13);
}
.stat dt {
  color: var(--ink-3);
}
.stat dd {
  margin: 0;
  font-weight: 600;
  color: var(--ink-1);
}
.stat--warn {
  color: var(--amber) !important;
}

.caps {
  margin-top: var(--s-3);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.caps li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  font-size: var(--t-11);
}
.caps__name {
  color: var(--ink-3);
}
.caps__risk {
  flex: none;
  font-weight: 650;
  color: var(--ink-4);
}
.caps__risk--R3,
.caps__risk--R4 {
  color: var(--rose);
}
.caps__risk--R2 {
  color: var(--amber);
}

.stage {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  /* Deliberately not the light page background. A WebGL canvas is transparent between frames —
     when it is resized or the tab composites a frame late — and whatever is behind it is what the
     user sees for that frame. Light behind the canvas is a white flash; dark behind it is a
     barely noticeable dip. The sky dome covers this as soon as the frame renders. */
  background: #1c2330;
}
.canvas {
  position: absolute;
  inset: 0;
}
.canvas :deep(canvas) {
  display: block;
}

.glerror {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--rose);
  font-size: var(--t-13);
}

/* ---- in-world card ---- */

.card {
  position: absolute;
  left: var(--s-4);
  bottom: calc(var(--s-4) + 62px);
  width: 292px;
  padding: var(--s-4);
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(18px) saturate(1.6);
  border: 1px solid var(--line-1);
  border-radius: var(--r-4);
  box-shadow: var(--sh-3);
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  z-index: 12;
}
.card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-2);
}
.card__head h2 {
  font-size: var(--t-16);
  font-weight: 640;
  letter-spacing: -0.01em;
}
.card__head p {
  font-size: var(--t-11);
  color: var(--ink-4);
}
.card__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.card__facts {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--s-2);
  padding: var(--s-3);
  background: var(--bg-3);
  border-radius: var(--r-2);
}
.card__facts dt {
  font-size: var(--t-11);
  color: var(--ink-4);
}
.card__facts dd {
  margin: 0;
  font-size: var(--t-18);
  font-weight: 650;
  letter-spacing: -0.02em;
}
.card__people {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.card__people button {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: 6px var(--s-2);
  border-radius: var(--r-1);
  font-size: var(--t-13);
  text-align: left;
  transition: background var(--fast) var(--ease);
}
.card__people button:hover {
  background: var(--bg-3);
}
.person__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ink-4);
  flex: none;
}
.person__dot--teal {
  background: var(--teal);
}
.person__dot--amber {
  background: var(--amber);
}
.person__dot--rose {
  background: var(--rose);
}
.person__dot--sky {
  background: var(--sky);
}
.person__state {
  margin-left: auto;
  font-size: var(--t-11);
  color: var(--ink-4);
  flex: none;
}
.card__objective {
  font-size: var(--t-12);
  color: var(--ink-2);
  line-height: 1.6;
}
.card__foot {
  display: flex;
  justify-content: flex-end;
}

/* ---- hud ---- */

.hud {
  position: absolute;
  display: flex;
  align-items: center;
  gap: var(--s-2);
  pointer-events: none;
}
.hud > * {
  pointer-events: auto;
}
.hud--tl {
  top: var(--s-4);
  left: var(--s-4);
}
.hud--bc {
  bottom: var(--s-4);
  left: 50%;
  transform: translateX(-50%);
  padding: 5px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid var(--line-1);
  backdrop-filter: blur(18px) saturate(1.6);
  box-shadow: var(--sh-2);
}
.hud--bl {
  /* Bottom-left is where the region card opens, so the warning chip sits beside the view bar. */
  bottom: calc(var(--s-4) + 52px);
  left: 50%;
  transform: translateX(-50%);
}
.hud--br {
  bottom: var(--s-4);
  right: var(--s-4);
}
.hud__label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding-left: var(--s-3);
  font-size: var(--t-11);
  color: var(--ink-4);
  font-weight: 600;
  letter-spacing: 0.06em;
}
.hint {
  font-size: var(--t-11);
  color: rgba(27, 31, 38, 0.55);
  background: rgba(255, 255, 255, 0.7);
  padding: 4px 10px;
  border-radius: var(--r-pill);
  backdrop-filter: blur(10px);
}

.seg {
  display: inline-flex;
  padding: 3px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid var(--line-1);
  backdrop-filter: blur(18px) saturate(1.6);
  box-shadow: var(--sh-1);
}
.seg__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 var(--s-3);
  border-radius: var(--r-pill);
  font-size: var(--t-12);
  font-weight: 560;
  color: var(--ink-3);
  white-space: nowrap;
  transition:
    background var(--fast) var(--ease),
    color var(--fast) var(--ease);
}
.seg__btn:hover {
  color: var(--ink-1);
}
.seg__btn--on {
  background: var(--ink-1);
  color: #ffffff;
}
/* The plain `:hover` rule above has the same specificity and comes first, so without this the
   selected pill turns dark-on-dark while the pointer rests on it. */
.seg__btn--on:hover {
  color: #ffffff;
}

@media (max-width: 720px) {
  .board__body {
    width: min(248px, calc(100vw - var(--s-3) * 2));
  }
  .hud--bc {
    left: var(--s-3);
    right: var(--s-3);
    transform: none;
    justify-content: space-between;
    flex-wrap: wrap;
    border-radius: var(--r-3);
  }
  .hud__label,
  .hint {
    display: none;
  }
  .hud--tl .seg__btn span {
    display: none;
  }
  .hud--bl {
    left: var(--s-3);
    bottom: calc(var(--s-4) + 100px);
  }
  .card {
    left: var(--s-3);
    right: var(--s-3);
    width: auto;
  }
}
</style>
