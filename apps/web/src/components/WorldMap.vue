<script setup lang="ts">
/**
 * The world map (WH-SPEC-001 §25).
 *
 * Rendering rules that matter:
 *
 *  - **Every mark on the canvas comes from the projection.** A building exists because a region
 *    exists; a dot exists because an agent instance exists; a line exists because a presence session
 *    exists. There is no decorative motion that implies activity.
 *  - **Animation is a transition, never a state.** When an agent moves between regions, the sprite
 *    interpolates; the underlying state has already changed. Finishing an animation never marks
 *    anything complete (§25.3).
 *  - **Reduced motion is honoured at the source.** With motion off, positions snap and pulses stop,
 *    but the information is identical.
 *  - **Hit testing is real.** Clicking a building or a dot selects the real id, so the panel that
 *    opens is the actual object, not a canvas-only fabrication.
 *
 * Layout is deterministic from ids so the map does not reshuffle on every update — a moving map is
 * unreadable and, worse, makes the user think something changed.
 */
import { Application, Container, Graphics, Text } from 'pixi.js';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { worldStore } from '../store.js';

const state = worldStore.state;
const host = ref<HTMLDivElement | null>(null);

let app: Application | null = null;
/**
 * Set only after `app.init()` resolves. `app` is non-null during init, but its renderer is not:
 * a projection arriving in that window would otherwise dereference `app.screen` and throw.
 */
let ready = false;
let scene: Container | null = null;
let resizeObserver: ResizeObserver | null = null;
/** Renderer unavailable (no WebGL, driver refused): list view is the honest fallback. */
const canvasFailed = ref(false);
/** Sprite positions per agent, so movement can interpolate between projections. */
const agentPositions = new Map<string, { x: number; y: number; tx: number; ty: number }>();
let animationFrame: number | null = null;
let disposed = false;

const palette = {
  card: 0x131c28,
  cardHover: 0x182433,
  border: 0x2c3d51,
  borderSelected: 0x3ddc97,
  text: 0xe6eef8,
  textDim: 0x9fb0c4,
  accent: 0x3ddc97,
  info: 0x4cc2ff,
  warn: 0xf5b544,
  danger: 0xff5c6c,
  violet: 0xa78bfa,
  link: 0x2f4a63,
};

const HEALTH_COLOUR: Record<string, number> = {
  healthy: palette.accent,
  degraded: palette.warn,
  unhealthy: palette.danger,
  unknown: palette.textDim,
};

function activityColour(activity: string): number {
  switch (activity) {
    case 'sleeping':
      return 0x55677d;
    case 'queued':
      return 0x7b8fa6;
    case 'reasoning':
      return palette.info;
    case 'executing':
      return palette.accent;
    case 'waiting_approval':
      return palette.warn;
    case 'verifying':
      return palette.violet;
    case 'blocked':
      return 0xf08a5d;
    case 'failed':
      return palette.danger;
    case 'paused':
      return 0x8b9bb0;
    default:
      return 0x6b7f96;
  }
}

/** Deterministic small offset from an id, so a building's wobble is stable across updates. */
function hashOffset(id: string, amplitude: number): number {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  }
  return ((hash % 1000) / 1000 - 0.5) * 2 * amplitude;
}

const visibleRegions = computed(() => state.view?.world.regions ?? []);

/** Match the renderer to its container. Cheap and idempotent; safe to call on every resize. */
function resizeCanvas(): void {
  if (app === null || !ready || host.value === null) return;
  const width = Math.max(1, Math.round(host.value.clientWidth));
  const height = Math.max(1, Math.round(host.value.clientHeight));
  if (app.screen.width === width && app.screen.height === height) return;
  app.renderer.resize(width, height);
}

function destroyScene(): void {
  if (animationFrame !== null) {
    cancelAnimationFrame(animationFrame);
    animationFrame = null;
  }
  if (scene !== null) {
    scene.destroy({ children: true });
    scene = null;
  }
  agentPositions.clear();
}

/**
 * Draw one frame from the current projection.
 *
 * Rebuilt from scratch on each projection rather than diffing sprites: with tens of regions this is
 * cheap, and it removes the whole class of "sprite outlived its object" bugs. The only thing carried
 * across frames is the agent position, which is what the interpolation needs.
 */
function draw(): void {
  if (app === null || disposed || !ready) return;
  const view = state.view;
  const width = app.screen.width;
  const height = app.screen.height;

  if (scene === null) {
    scene = new Container();
    app.stage.addChild(scene);
  }

  // Clear children but keep agent targets for interpolation.
  for (const child of [...scene.children]) {
    child.destroy({ children: true });
  }

  if (view === null) return;

  const regions = view.world.regions;
  if (regions.length === 0) {
    const empty = new Text({
      text: 'No regions yet. Create one through the region-creator to populate the world.',
      style: { fontFamily: 'Inter, sans-serif', fontSize: 13, fill: palette.textDim },
    });
    empty.x = width / 2 - empty.width / 2;
    empty.y = height / 2 - 10;
    scene.addChild(empty);
    return;
  }

  // --- background: a faint dot grid, so the space reads as a coordinate plane -----
  const dots = new Graphics();
  const step = 36;
  for (let gx = step; gx < width; gx += step) {
    for (let gy = step; gy < height; gy += step) {
      dots.circle(gx, gy, 0.7).fill({ color: 0x2f4055, alpha: 0.18 });
    }
  }
  scene.addChild(dots);

  // --- layout: a centred grid that adapts to the number of regions -------------
  // Cells are capped as well as floored: with three regions on a wide screen an uncapped grid
  // stretches each cell across half the canvas and the cards drift apart into unrelated islands.
  const columns = Math.max(1, Math.ceil(Math.sqrt(regions.length)));
  const rows = Math.ceil(regions.length / columns);
  const pad = 40;
  const cellW = Math.min(Math.max((width - pad * 2) / columns, 180), 380);
  const cellH = Math.min(Math.max((height - pad * 2) / rows, 150), 250);
  const buildingW = Math.min(cellW - 28, 316);
  const buildingH = Math.min(cellH - 28, 196);

  // Centre the whole grid rather than anchoring to the top-left: an off-centre world looks
  // accidental and leaves a dead band at the bottom.
  const gridW = columns * cellW;
  const gridH = rows * cellH;
  const originX = (width - gridW) / 2;
  const originY = (height - gridH) / 2;

  const positions = new Map<string, { x: number; y: number }>();

  regions.forEach((region, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = originX + column * cellW + (cellW - buildingW) / 2 + hashOffset(region.region_id, 6);
    const y = originY + row * cellH + (cellH - buildingH) / 2 + hashOffset(region.slug, 6);
    positions.set(region.region_id, { x, y });

    const selected = state.selectedRegionId === region.region_id;

    const card = new Graphics()
      .roundRect(x, y, buildingW, buildingH, 12)
      .fill({ color: selected ? palette.cardHover : palette.card, alpha: 0.96 })
      .stroke({
        width: selected ? 2 : 1,
        color: selected ? palette.borderSelected : palette.border,
        alpha: 1,
      });

    // Health strip along the top edge: colour is paired with the text label below.
    const health = new Graphics()
      .roundRect(x, y, buildingW, 3, 1.5)
      .fill({ color: HEALTH_COLOUR[region.health] ?? palette.textDim, alpha: 0.95 });

    const name = new Text({
      text: region.display_name,
      style: {
        fontFamily: 'Inter, sans-serif',
        fontSize: 13,
        fontWeight: '600',
        fill: palette.text,
        wordWrap: true,
        wordWrapWidth: buildingW - 24,
      },
    });
    name.x = x + 12;
    name.y = y + 12;

    const meta = new Text({
      text: `${region.kind} · ${region.state} · ${region.health}`,
      style: { fontFamily: 'JetBrains Mono, monospace', fontSize: 10.5, fill: palette.textDim },
    });
    meta.x = x + 13;
    meta.y = y + 36;

    const occupancy = new Text({
      text: `${region.worker_count} workers · ${region.observer_count} observers`,
      style: { fontFamily: 'JetBrains Mono, monospace', fontSize: 10.5, fill: palette.textDim },
    });
    occupancy.x = x + 13;
    occupancy.y = y + 54;

    const taskLine = new Text({
      text:
        region.running_tasks > 0
          ? `${region.running_tasks} task${region.running_tasks === 1 ? '' : 's'} running`
          : 'idle',
      style: {
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 10.5,
        fill: region.running_tasks > 0 ? palette.accent : palette.textDim,
      },
    });
    taskLine.x = x + 12;
    taskLine.y = y + buildingH - 22;

    // Hit area: the whole card is clickable, with a generous target (§7.7 touch).
    const hit = new Graphics()
      .roundRect(x, y, buildingW, buildingH, 12)
      .fill({ color: 0x000000, alpha: 0.001 });
    hit.eventMode = 'static';
    hit.cursor = 'pointer';
    hit.on('pointertap', () => {
      worldStore.selectRegion(region.region_id);
    });

    scene!.addChild(card, health, name, meta, occupancy, taskLine, hit);
  });

  // --- presence links ---------------------------------------------------------
  for (const link of view.world.links) {
    const from = positions.get(link.from_region_id);
    const to = positions.get(link.to_region_id);
    if (from === undefined || to === undefined) continue;

    const startX = from.x + buildingW / 2;
    const startY = from.y + buildingH / 2;
    const endX = to.x + buildingW / 2;
    const endY = to.y + buildingH / 2;
    const midX = (startX + endX) / 2;
    const midY = (startY + endY) / 2 - Math.abs(endX - startX) * 0.12 - 24;

    const curve = new Graphics()
      .moveTo(startX, startY)
      .quadraticCurveTo(midX, midY, endX, endY)
      .stroke({ width: 1.5, color: palette.link, alpha: 0.9 });
    scene!.addChild(curve);
  }

  // --- agents -----------------------------------------------------------------
  const agents = view.world.agents;
  const perRegion = new Map<string, number>();

  for (const agent of agents) {
    const region = agent.region_id === null ? undefined : positions.get(agent.region_id);
    if (region === undefined) continue;

    const slot = perRegion.get(agent.region_id!) ?? 0;
    perRegion.set(agent.region_id!, slot + 1);

    // Arrange dots along the bottom edge of the building, wrapping after five.
    const perRow = 5;
    const dx = 14 + (slot % perRow) * 18;
    const dy = buildingH - 46 - Math.floor(slot / perRow) * 18;
    const targetX = region.x + dx;
    const targetY = region.y + dy;

    const existing = agentPositions.get(agent.agent_instance_id);
    if (existing === undefined) {
      agentPositions.set(agent.agent_instance_id, {
        x: targetX,
        y: targetY,
        tx: targetX,
        ty: targetY,
      });
    } else {
      existing.tx = targetX;
      existing.ty = targetY;
    }

    const position = agentPositions.get(agent.agent_instance_id)!;
    const colour = activityColour(agent.activity);
    const selected = state.selectedAgentId === agent.agent_instance_id;

    const dot = new Graphics()
      .circle(position.x, position.y, selected ? 8 : 6.5)
      .fill({ color: colour, alpha: 0.95 });

    const ring =
      selected || agent.possibly_stalled
        ? new Graphics().circle(position.x, position.y, 12).stroke({
            width: 1.5,
            color: agent.possibly_stalled ? palette.warn : palette.text,
            alpha: 0.8,
          })
        : null;

    const hit = new Graphics()
      .circle(position.x, position.y, 16)
      .fill({ color: 0x000000, alpha: 0.001 });
    hit.eventMode = 'static';
    hit.cursor = 'pointer';
    hit.on('pointertap', () => {
      if (agent.region_id !== null) worldStore.selectRegion(agent.region_id);
      worldStore.selectAgent(agent.agent_instance_id);
    });

    if (ring !== null) scene!.addChild(ring);
    scene!.addChild(dot, hit);
  }
}

/**
 * Interpolate agent positions.
 *
 * A fixed 140 ms ease is used regardless of distance, so a long move does not look like a slow
 * connection. With motion off the position is set directly.
 */
function animate(): void {
  if (disposed || app === null || !ready) return;
  const reduce = state.reduceMotion;

  let moved = false;
  for (const position of agentPositions.values()) {
    if (reduce) {
      position.x = position.tx;
      position.y = position.ty;
      continue;
    }
    const dx = position.tx - position.x;
    const dy = position.ty - position.y;
    if (Math.abs(dx) < 0.4 && Math.abs(dy) < 0.4) {
      position.x = position.tx;
      position.y = position.ty;
      continue;
    }
    position.x += dx * 0.18;
    position.y += dy * 0.18;
    moved = true;
  }

  if (moved) draw();
  animationFrame = requestAnimationFrame(animate);
}

onMounted(async () => {
  if (host.value === null) return;

  app = new Application();
  try {
    await app.init({
      backgroundAlpha: 0,
      antialias: true,
      // No `resizeTo`: it only listens for window resizes, so opening the side panel (a layout
      // change with no window resize) would leave the canvas wider than its container.
      resolution: Math.min(window.devicePixelRatio, 2),
      autoDensity: true,
    });
  } catch {
    // The world still has to be readable without a canvas: say so and offer the list.
    app = null;
    canvasFailed.value = true;
    worldStore.showList();
    return;
  }
  ready = true;
  host.value.appendChild(app.canvas);
  resizeCanvas();
  draw();
  animationFrame = requestAnimationFrame(animate);

  resizeObserver = new ResizeObserver(() => {
    // The element can change size without the window changing size (side panel opening, grid
    // reflow), so the renderer is resized here rather than by Pixi's window-based resizeTo.
    resizeCanvas();
    draw();
  });
  resizeObserver.observe(host.value);
});

watch(
  () => [
    state.view?.as_of_sequence,
    state.selectedRegionId,
    state.selectedAgentId,
    state.reduceMotion,
    state.listMode,
  ],
  () => {
    if (!state.listMode) draw();
  },
);

onBeforeUnmount(() => {
  disposed = true;
  resizeObserver?.disconnect();
  resizeObserver = null;
  destroyScene();
  app?.destroy(true, { children: true });
  app = null;
});
</script>

<template>
  <div class="map">
    <!-- List mode is a real alternative view of the same projection, not a fallback error page. -->
    <p v-if="canvasFailed" class="canvas-note">
      The 2D canvas could not start in this browser, so the world is shown as a list. Nothing is
      missing — every region and agent below comes from the same projection.
    </p>
    <div v-if="state.listMode" class="list scroll">
      <div v-if="visibleRegions.length === 0" class="empty dim">
        No regions yet. The region-creator is where the first one comes from.
      </div>
      <article
        v-for="region in visibleRegions"
        :key="region.region_id"
        class="row"
        :class="{ selected: state.selectedRegionId === region.region_id }"
        tabindex="0"
        role="button"
        @click="worldStore.selectRegion(region.region_id)"
        @keydown.enter="worldStore.selectRegion(region.region_id)"
      >
        <div>
          <h3>{{ region.display_name }}</h3>
          <p class="dim mono" style="font-size: 11px">
            {{ region.slug }} · {{ region.kind }} · {{ region.state }}
          </p>
        </div>
        <div class="stats">
          <span class="chip"
            ><span
              class="dot"
              :style="{
                background: HEALTH_COLOUR[region.health]
                  ? `#${HEALTH_COLOUR[region.health]!.toString(16).padStart(6, '0')}`
                  : 'var(--text-faint)',
              }"
            ></span
            >{{ region.health }}</span
          >
          <span class="chip mono">{{ region.worker_count }}w / {{ region.observer_count }}o</span>
          <span class="chip mono">{{ region.running_tasks }} tasks</span>
        </div>
      </article>

      <h3 class="agents-title">Agents</h3>
      <div
        v-for="agent in state.view?.world.agents ?? []"
        :key="agent.agent_instance_id"
        class="row agent"
        :class="[
          `a-${agent.activity}`,
          { selected: state.selectedAgentId === agent.agent_instance_id },
        ]"
        tabindex="0"
        role="button"
        @click="worldStore.selectAgent(agent.agent_instance_id)"
        @keydown.enter="worldStore.selectAgent(agent.agent_instance_id)"
      >
        <div class="agent-main">
          <span class="dot activity-dot"></span>
          <div>
            <h3>
              {{ agent.display_name }} <span class="faint">· {{ agent.role }}</span>
            </h3>
            <p class="dim" style="font-size: 11.5px">
              {{ agent.task_title ?? 'no task'
              }}<span v-if="agent.current_step"> · {{ agent.current_step }}</span>
            </p>
          </div>
        </div>
        <span class="chip">{{ agent.activity }}</span>
      </div>
    </div>

    <div v-show="!state.listMode" ref="host" class="canvas-host"></div>
  </div>
</template>

<style scoped>
.map {
  position: absolute;
  inset: 0;
}

.canvas-host {
  position: absolute;
  inset: 0;
}

.list {
  position: absolute;
  inset: 0;
  padding: 16px;
  display: grid;
  gap: 10px;
  align-content: start;
  background: var(--bg-sunken);
}

.canvas-note {
  position: relative;
  z-index: 1;
  margin: 12px 16px 0;
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 1px solid var(--warn-dim, var(--border));
  background: var(--panel);
  color: var(--text-dim);
  font-size: 12px;
  line-height: 1.5;
}

.empty {
  padding: 40px;
  text-align: center;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--panel);
  cursor: pointer;
}

.row:hover {
  background: var(--panel-hover);
}

.row.selected {
  border-color: var(--accent-dim);
}

.row h3 {
  font-size: 13.5px;
}

.stats {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.agents-title {
  margin-top: 10px;
  font-size: 12px;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}

.agent {
  align-items: center;
}

.agent-main {
  display: flex;
  align-items: center;
  gap: 10px;
}
</style>
