<script setup lang="ts">
/**
 * Design-review world scene (2.5D isometric).
 *
 * Every object and every line in this scene is derived from the same projection the production
 * map uses:
 *
 *  - a platform/building exists because `world.regions` has a region;
 *  - a character exists because `world.agents` has an instance;
 *  - a curve exists because `world.links` has a presence-session movement;
 *  - an orb travels only while that real link exists.
 *
 * There is no synthetic activity: an agent that is sleeping does not bob like a working one, and
 * an idle world has no travelling light. Camera motion (pan/zoom) and hover are view state, not
 * runtime state.
 */
import 'pixi.js/unsafe-eval';
import 'pixi.js/events';
import { Application, Container, Graphics, GraphicsContext, Matrix, Text, Texture } from 'pixi.js';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { DeepReadonly } from 'vue';

import { ApiFailure, api, type AgentActivity, type WorldLayout, type WorldView } from '../api.js';
import { label } from '../labels.js';
import { worldStore } from '../store.js';

type ProjectionView = DeepReadonly<WorldView>;
type Region = ProjectionView['world']['regions'][number];
type Agent = ProjectionView['world']['agents'][number];

interface Placement {
  readonly region: Region;
  x: number;
  y: number;
  readonly rx: number;
  readonly ry: number;
  readonly height: number;
}

interface RegionVisual {
  readonly placement: Placement;
  readonly container: Container;
  readonly label: Container;
}

interface AgentVisual {
  readonly container: Container;
  readonly body: Graphics;
  readonly tag: Container;
  readonly ring: Graphics;
  activity: AgentActivity;
  selected: boolean;
  targetX: number;
  targetY: number;
  phase: number;
}

interface LinkVisual {
  readonly x0: number;
  readonly y0: number;
  readonly cx: number;
  readonly cy: number;
  readonly x1: number;
  readonly y1: number;
  readonly orb: Container;
  t: number;
  readonly speed: number;
}

const host = ref<HTMLDivElement | null>(null);
const canvasFailed = ref(false);
const layoutStatus = ref<'idle' | 'saving' | 'saved' | 'error'>('idle');
const state = worldStore.state;

const hasRegions = computed(() => (state.view?.world.regions.length ?? 0) > 0);
const regionCount = computed(() => state.view?.world.regions.length ?? 0);
const agentCount = computed(() => state.view?.world.agents.length ?? 0);
const visibleRegions = computed(() => state.view?.world.regions ?? []);
const dockOpen = computed(
  () =>
    state.selectedAgentId !== null ||
    state.selectedTaskId !== null ||
    state.selectedRegionId !== null ||
    state.showApprovals ||
    state.showSafety ||
    state.showWork ||
    state.showCreator ||
    state.showDevices,
);

function hexColour(value: number): string {
  return `#${value.toString(16).padStart(6, '0')}`;
}

let app: Application | null = null;
let ready = false;
let disposed = false;
let camera: Container | null = null;
let gridLayer: Container | null = null;
let linkLayer: Container | null = null;
let regionLayer: Container | null = null;
let agentLayer: Container | null = null;
let orbLayer: Container | null = null;
let resizeObserver: ResizeObserver | null = null;
let animationFrame: number | null = null;
let lastTick = 0;

const placements = new Map<string, Placement>();
const regionVisuals = new Map<string, RegionVisual>();
const agentVisuals = new Map<string, AgentVisual>();
const linkVisuals: LinkVisual[] = [];

let scale = 1;
let offsetX = 0;
let offsetY = 0;
let userMovedCamera = false;
let fittedSignature = '';
let regionSetSignature = '';
let narrowLayout = false;
let hoverRegionId: string | null = null;
let hoverAgentId: string | null = null;

let pointerDown = false;
let pointerMoved = false;
let lastPointerX = 0;
let lastPointerY = 0;
let draggingRegionId: string | null = null;
let savedLayout: WorldLayout | null = null;
let layoutSaveTimer: ReturnType<typeof setTimeout> | null = null;
let layoutSaveRunning = false;
let layoutSavePending = false;
let layoutLoadedFor: string | null = null;
let layoutLoadingFor: string | null = null;

const PALETTE = {
  grid: 0x6fa7ad,
  platform: 0x143b44,
  platformSelected: 0x1d5d61,
  platformEdge: 0x4f9a99,
  edgeSelected: 0x55e6b0,
  buildingTop: 0x3a737b,
  buildingLeft: 0x1d4952,
  buildingRight: 0x275d66,
  buildingTopWarm: 0x665630,
  buildingLeftWarm: 0x3f3422,
  buildingRightWarm: 0x4d3f27,
  window: 0x9af2dc,
  windowWarm: 0xffd08a,
  text: 0xe8f3f2,
  dim: 0x91aaad,
  faint: 0x5f787c,
  mint: 0x55e6b0,
  cyan: 0x58c8ff,
  amber: 0xf5b95c,
  coral: 0xff7a7a,
  ice: 0xa8d8e0,
  shadow: 0x000000,
};

const ACTIVITY_COLOUR: Record<string, number> = {
  idle: 0x7f9a9e,
  sleeping: 0x566b70,
  queued: 0x8aa0a4,
  reasoning: PALETTE.cyan,
  waiting_tool: 0x45b9e8,
  executing: PALETTE.mint,
  waiting_approval: PALETTE.amber,
  verifying: 0x8dd6c4,
  blocked: 0xf08a6a,
  failed: PALETTE.coral,
  paused: 0x93a6aa,
  offline: 0x566b70,
  result_unknown: 0xe8a1c8,
};

const ANIMATED_ACTIVITIES = new Set<AgentActivity>([
  'reasoning',
  'waiting_tool',
  'executing',
  'verifying',
  'waiting_approval',
]);

function hash(id: string): number {
  let value = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    value ^= id.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function jitter(id: string, amount: number): number {
  return ((hash(id) % 1000) / 1000) * amount - amount / 2;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function diamond(cx: number, cy: number, rx: number, ry: number): number[] {
  return [cx, cy - ry, cx + rx, cy, cx, cy + ry, cx - rx, cy];
}

function drawIsoBox(
  g: Graphics,
  cx: number,
  baseY: number,
  halfW: number,
  halfD: number,
  height: number,
  colours: { top: number; left: number; right: number },
  alpha = 1,
): void {
  g.poly([
    cx,
    baseY - height - halfD,
    cx + halfW,
    baseY - height,
    cx,
    baseY - height + halfD,
    cx - halfW,
    baseY - height,
  ])
    .fill({ color: colours.top, alpha })
    .stroke({ width: 1, color: 0x7fc7c8, alpha: 0.14 });
  g.poly([
    cx - halfW,
    baseY - height,
    cx,
    baseY - height + halfD,
    cx,
    baseY + halfD,
    cx - halfW,
    baseY,
  ])
    .fill({ color: colours.left, alpha })
    .stroke({ width: 1, color: 0x7fc7c8, alpha: 0.08 });
  g.poly([
    cx + halfW,
    baseY - height,
    cx,
    baseY - height + halfD,
    cx,
    baseY + halfD,
    cx + halfW,
    baseY,
  ])
    .fill({ color: colours.right, alpha })
    .stroke({ width: 1, color: 0x7fc7c8, alpha: 0.08 });
  g.moveTo(cx - halfW, baseY - height)
    .lineTo(cx, baseY - height - halfD)
    .lineTo(cx + halfW, baseY - height)
    .stroke({ width: 1.2, color: PALETTE.ice, alpha: 0.28 });
}

function drawPlatform(g: Graphics, placement: Placement, selected: boolean): void {
  const { x, y, rx, ry } = placement;
  const thickness = 16;

  g.ellipse(x, y + ry * 0.45, rx * 1.45, ry * 1.5).fill({
    color: selected ? PALETTE.mint : PALETTE.cyan,
    alpha: selected ? 0.055 : 0.026,
  });
  g.ellipse(x, y + ry * 0.62, rx * 0.92, ry * 0.58).fill({ color: PALETTE.shadow, alpha: 0.5 });
  g.poly(diamond(x, y + thickness, rx, ry)).fill({ color: 0x06151a, alpha: 0.98 });
  g.poly(diamond(x, y, rx, ry))
    .fill({ color: selected ? PALETTE.platformSelected : PALETTE.platform, alpha: 0.99 })
    .stroke({
      width: selected ? 2.4 : 1.2,
      color: selected ? PALETTE.edgeSelected : PALETTE.platformEdge,
      alpha: selected ? 0.95 : 0.55,
    });
  g.poly(diamond(x, y, rx * 0.82, ry * 0.82)).stroke({
    width: 1,
    color: selected ? PALETTE.edgeSelected : PALETTE.platformEdge,
    alpha: selected ? 0.4 : 0.16,
  });

  // Front edge light: reads as a physical rim rather than a card border.
  g.moveTo(x - rx * 0.64, y + ry * 0.36)
    .quadraticCurveTo(x, y + ry * 0.72, x + rx * 0.64, y + ry * 0.36)
    .stroke({
      width: selected ? 2 : 1,
      color: selected ? PALETTE.mint : PALETTE.cyan,
      alpha: selected ? 0.9 : 0.2,
    });
}

function drawServiceBuilding(g: Graphics, placement: Placement): void {
  const { x, y } = placement;
  const baseY = y + 8;
  const variant = hash(placement.region.region_id) % 3;
  const accent = variant === 0 ? PALETTE.windowWarm : variant === 1 ? PALETTE.window : PALETTE.ice;

  if (variant === 1) {
    // Twin towers: one shared podium, a bridge, and an antenna on the taller mast.
    drawIsoBox(g, x, baseY + 12, 64, 32, 36, {
      top: PALETTE.buildingTop,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    drawIsoBox(g, x - 32, baseY, 28, 14, 122, {
      top: PALETTE.buildingTop,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    drawIsoBox(g, x + 34, baseY, 24, 12, 156, {
      top: PALETTE.buildingTop,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    drawIsoBox(g, x + 1, baseY - 88, 33, 8, 12, {
      top: 0x32636a,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    g.rect(x - 54, baseY - 108, 4, 86).fill({ color: accent, alpha: 0.34 });
    g.rect(x + 26, baseY - 142, 4, 118).fill({ color: accent, alpha: 0.3 });
    g.moveTo(x + 34, baseY - 156)
      .lineTo(x + 34, baseY - 220)
      .stroke({ width: 1.4, color: PALETTE.ice, alpha: 0.55 });
    g.circle(x + 34, baseY - 223, 3).fill({ color: PALETTE.coral, alpha: 0.9 });
    g.circle(x + 34, baseY - 223, 8).stroke({ width: 1, color: PALETTE.coral, alpha: 0.25 });
    return;
  }

  if (variant === 2) {
    // Low fabrication campus: a wide hall, a raised plant room, and a dish.
    drawIsoBox(g, x, baseY + 10, 70, 35, 46, {
      top: PALETTE.buildingTop,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    drawIsoBox(g, x - 38, baseY, 30, 15, 92, {
      top: PALETTE.buildingTop,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    drawIsoBox(g, x + 40, baseY, 26, 13, 70, {
      top: PALETTE.buildingTop,
      left: PALETTE.buildingLeft,
      right: PALETTE.buildingRight,
    });
    g.rect(x - 62, baseY - 78, 4, 62).fill({ color: accent, alpha: 0.3 });
    g.rect(x + 34, baseY - 58, 4, 44).fill({ color: accent, alpha: 0.26 });
    g.ellipse(x + 6, baseY - 96, 24, 9).stroke({ width: 1.3, color: PALETTE.cyan, alpha: 0.5 });
    g.arc(x + 6, baseY - 96, 34, -Math.PI * 0.9, -Math.PI * 0.1).stroke({
      width: 1,
      color: PALETTE.cyan,
      alpha: 0.3,
    });
    return;
  }

  drawIsoBox(g, x - 36, baseY + 14, 36, 18, 62, {
    top: PALETTE.buildingTop,
    left: PALETTE.buildingLeft,
    right: PALETTE.buildingRight,
  });
  drawIsoBox(g, x + 22, baseY + 7, 28, 14, 96, {
    top: PALETTE.buildingTop,
    left: PALETTE.buildingLeft,
    right: PALETTE.buildingRight,
  });
  drawIsoBox(g, x - 8, baseY, 54, 27, 148, {
    top: PALETTE.buildingTop,
    left: PALETTE.buildingLeft,
    right: PALETTE.buildingRight,
  });
  drawIsoBox(g, x - 8, baseY - 148, 26, 13, 30, {
    top: PALETTE.buildingTop,
    left: PALETTE.buildingLeft,
    right: PALETTE.buildingRight,
  });

  // Lit vertical strips on the main faces.
  g.rect(x - 52, baseY - 132, 5, 108).fill({ color: accent, alpha: 0.34 });
  g.rect(x + 34, baseY - 120, 5, 92).fill({ color: accent, alpha: 0.26 });
  g.rect(x - 30, baseY - 130, 3, 98).fill({ color: PALETTE.ice, alpha: 0.12 });

  for (let floor = 0; floor < 5; floor += 1) {
    const floorY = baseY - 128 + floor * 22;
    g.moveTo(x - 54, floorY)
      .lineTo(x, floorY + 27)
      .stroke({ width: 1, color: accent, alpha: 0.12 });
    g.moveTo(x + 54, floorY)
      .lineTo(x, floorY + 27)
      .stroke({ width: 1, color: accent, alpha: 0.09 });
  }

  // Antenna and beacon: a silhouette cue, not an activity indicator.
  g.moveTo(x - 8, baseY - 178)
    .lineTo(x - 8, baseY - 238)
    .stroke({ width: 1.4, color: PALETTE.ice, alpha: 0.55 });
  g.circle(x - 8, baseY - 241, 3).fill({ color: PALETTE.coral, alpha: 0.9 });
  g.circle(x - 8, baseY - 241, 8).stroke({ width: 1, color: PALETTE.coral, alpha: 0.25 });
}

function drawDeviceBuilding(g: Graphics, placement: Placement): void {
  const { x, y } = placement;
  const baseY = y + 10;

  drawIsoBox(g, x, baseY, 66, 33, 46, {
    top: 0x2a545c,
    left: 0x173a42,
    right: 0x1e4850,
  });
  drawIsoBox(g, x + 4, baseY - 46, 34, 17, 92, {
    top: 0x30646c,
    left: 0x1a4149,
    right: 0x23525a,
  });
  drawIsoBox(g, x - 42, baseY - 34, 14, 8, 52, {
    top: 0x3c5752,
    left: 0x243a38,
    right: 0x2d4743,
  });

  // A glass face with two signal arcs: the device region reads as a relay, not an office tower.
  g.poly([x + 4, baseY - 132, x + 34, baseY - 117, x + 34, baseY - 62, x + 4, baseY - 77])
    .fill({ color: 0x2b7f86, alpha: 0.22 })
    .stroke({ width: 1, color: PALETTE.cyan, alpha: 0.35 });
  g.arc(x + 8, baseY - 122, 26, -Math.PI * 0.62, -Math.PI * 0.05).stroke({
    width: 1.5,
    color: PALETTE.cyan,
    alpha: 0.6,
  });
  g.arc(x + 8, baseY - 122, 40, -Math.PI * 0.62, -Math.PI * 0.05).stroke({
    width: 1,
    color: PALETTE.cyan,
    alpha: 0.3,
  });
  g.circle(x - 42, baseY - 86, 3).fill({ color: PALETTE.amber, alpha: 0.9 });
}

function drawVirtualBuilding(g: Graphics, placement: Placement): void {
  const { x, y } = placement;
  const baseY = y + 4;

  for (let step = 0; step < 3; step += 1) {
    const size = 58 - step * 12;
    drawIsoBox(g, x, baseY - step * 26, size, size * 0.5, 26, {
      top: 0x245059,
      left: 0x14343c,
      right: 0x1b434b,
    });
  }

  // Dome + portal ring. The fill is translucent so the structure stays readable at a distance.
  g.ellipse(x, baseY - 104, 44, 52).fill({ color: 0x2a8d8e, alpha: 0.12 });
  g.ellipse(x, baseY - 104, 44, 52).stroke({ width: 1.2, color: PALETTE.ice, alpha: 0.42 });
  g.ellipse(x, baseY - 104, 27, 34).stroke({ width: 1, color: PALETTE.mint, alpha: 0.45 });
  g.circle(x, baseY - 104, 6).fill({ color: PALETTE.mint, alpha: 0.65 });
  g.arc(x, baseY - 104, 54, Math.PI * 1.08, Math.PI * 1.92).stroke({
    width: 1.4,
    color: PALETTE.cyan,
    alpha: 0.35,
  });
}

function drawInformationBuilding(g: Graphics, placement: Placement): void {
  const { x, y } = placement;
  const baseY = y + 8;
  drawIsoBox(g, x, baseY, 62, 31, 58, {
    top: 0x365450,
    left: 0x203b39,
    right: 0x294745,
  });
  drawIsoBox(g, x, baseY - 58, 48, 24, 20, {
    top: 0x42635b,
    left: 0x28423d,
    right: 0x31504a,
  });
  for (let index = -2; index <= 2; index += 1) {
    g.rect(x + index * 18 - 2, baseY - 48, 4, 38).fill({ color: PALETTE.windowWarm, alpha: 0.28 });
  }
  g.moveTo(x - 54, baseY - 58)
    .lineTo(x + 54, baseY - 58)
    .stroke({ width: 1, color: PALETTE.ice, alpha: 0.3 });
}

function drawRegionLabel(placement: Placement, selected: boolean): Container {
  const container = new Container();
  const compact = narrowLayout;
  const title = new Text({
    text: placement.region.display_name,
    style: {
      fontFamily: 'Inter, "PingFang SC", "Microsoft YaHei", sans-serif',
      fontSize: compact ? 14 : 12.5,
      fontWeight: '600',
      fill: PALETTE.text,
      letterSpacing: 0.2,
    },
  });
  const meta = new Text({
    text: `${label(placement.region.kind)} · ${label(placement.region.state)}`,
    style: {
      fontFamily: 'JetBrains Mono, monospace',
      fontSize: compact ? 10.5 : 9.5,
      fill: selected ? PALETTE.mint : PALETTE.dim,
    },
  });
  const occupancy = new Text({
    text: compact
      ? ''
      : `${placement.region.worker_count} 执行 · ${placement.region.observer_count} 观察 · ${placement.region.running_tasks} 任务`,
    style: {
      fontFamily: 'JetBrains Mono, monospace',
      fontSize: 9,
      fill: PALETTE.faint,
    },
  });

  const width = Math.max(title.width, meta.width, compact ? 0 : occupancy.width) + 30;
  const height = compact ? 42 : 52;
  const background = new Graphics()
    .roundRect(0, 0, width, height, 8)
    .fill({ color: 0x07171d, alpha: 0.88 })
    .stroke({
      width: 1,
      color: selected ? PALETTE.mint : PALETTE.platformEdge,
      alpha: selected ? 0.8 : 0.35,
    });
  const dot = new Graphics()
    .circle(12, 14, 3)
    .fill({ color: healthColour(placement.region.health), alpha: 0.95 });
  title.x = 21;
  title.y = 5;
  meta.x = 21;
  meta.y = 23;
  occupancy.x = 21;
  occupancy.y = 37;

  container.addChild(background, dot, title, meta);
  if (!compact) container.addChild(occupancy);
  container.x = placement.x - width / 2;
  container.y = placement.y - placement.height - (compact ? 46 : 52);
  container.alpha = selected ? 1 : 0.9;
  return container;
}

function healthColour(health: string): number {
  switch (health) {
    case 'healthy':
      return PALETTE.mint;
    case 'degraded':
      return PALETTE.amber;
    case 'unhealthy':
      return PALETTE.coral;
    default:
      return PALETTE.faint;
  }
}

function buildingFor(placement: Placement, g: Graphics): void {
  const kind = placement.region.kind;
  if (kind === 'device') drawDeviceBuilding(g, placement);
  else if (
    kind === 'virtual' ||
    kind === 'information' ||
    kind === 'research' ||
    kind === 'workspace'
  ) {
    if (kind === 'virtual') drawVirtualBuilding(g, placement);
    else drawInformationBuilding(g, placement);
  } else drawServiceBuilding(g, placement);
}

async function loadSavedLayout(force = false): Promise<void> {
  const principal = state.user?.id;
  if (
    principal === undefined ||
    (!force && layoutLoadedFor === principal) ||
    layoutLoadingFor === principal
  ) {
    return;
  }
  layoutLoadingFor = principal;
  try {
    const response = await api.worldLayout();
    savedLayout = response.layout;
    layoutLoadedFor = principal;
    layoutStatus.value = savedLayout === null ? 'idle' : 'saved';
    regionSetSignature = '';
    fittedSignature = '';
    syncScene();
    if (savedLayout?.viewport !== undefined && app !== null) {
      const viewport = savedLayout.viewport;
      scale = clamp(viewport.zoom, 0.42, 2.4);
      offsetX = app.screen.width / 2 - (viewport.center_x ?? 0) * scale;
      offsetY = app.screen.height / 2 - (viewport.center_y ?? 0) * scale;
      userMovedCamera = true;
      applyCamera();
    }
    updateLayoutEvidence();
  } catch (error) {
    if (error instanceof ApiFailure && error.status === 401) return;
    layoutStatus.value = 'error';
    console.error('World layout could not be loaded', error);
  } finally {
    layoutLoadingFor = null;
  }
}

function updateLayoutEvidence(): void {
  if (host.value === null) return;
  host.value.dataset.layoutVersion = String(savedLayout?.layout_version ?? 0);
  host.value.dataset.layoutStatus = layoutStatus.value;
  host.value.dataset.cameraScale = scale.toFixed(3);
  host.value.dataset.regionPositions = JSON.stringify(
    Object.fromEntries(
      [...placements].map(([id, placement]) => [id, { x: placement.x, y: placement.y }]),
    ),
  );
}

async function saveCurrentLayout(): Promise<void> {
  if (layoutSaveRunning) {
    layoutSavePending = true;
    return;
  }
  if (state.user === null || placements.size === 0 || app === null) return;
  layoutSaveRunning = true;
  layoutSavePending = false;
  layoutStatus.value = 'saving';
  updateLayoutEvidence();
  try {
    const response = await api.saveWorldLayout({
      regions: [...placements.values()].map((placement) => ({
        region_id: placement.region.region_id,
        x: Math.round(placement.x * 100) / 100,
        y: Math.round(placement.y * 100) / 100,
      })),
      viewport: {
        zoom: scale,
        center_x: (app.screen.width / 2 - offsetX) / scale,
        center_y: (app.screen.height / 2 - offsetY) / scale,
      },
      expected_version: savedLayout?.layout_version ?? 0,
    });
    savedLayout = response.layout;
    layoutStatus.value = 'saved';
  } catch (error) {
    layoutStatus.value = 'error';
    if (error instanceof ApiFailure && error.status === 409) await loadSavedLayout(true);
    else console.error('World layout could not be saved', error);
  } finally {
    updateLayoutEvidence();
    layoutSaveRunning = false;
    if (layoutSavePending) void saveCurrentLayout();
  }
}

function scheduleLayoutSave(): void {
  if (layoutSaveTimer !== null) clearTimeout(layoutSaveTimer);
  layoutSaveTimer = setTimeout(() => {
    layoutSaveTimer = null;
    void saveCurrentLayout();
  }, 500);
}

function layout(regions: readonly Region[]): void {
  placements.clear();
  const sorted = [...regions].sort((a, b) =>
    (a.slug || a.region_id).localeCompare(b.slug || b.region_id),
  );
  const count = sorted.length;
  narrowLayout = (app?.screen.width ?? 1440) < 620;

  sorted.forEach((region, index) => {
    const kind = region.kind;
    let x = 0;
    let y = 0;

    if (narrowLayout && count > 1) {
      // A narrow viewport gets a vertical world: two columns make every building too small to
      // read, while a column keeps the labels legible and leaves room for panning.
      y = (index - (count - 1) / 2) * 300;
      x = index % 2 === 0 ? -72 : 72;
    } else if (count === 1) {
      x = 0;
      y = 0;
    } else if (count <= 6) {
      const angle = -Math.PI / 2 + (index / count) * Math.PI * 2;
      x = Math.cos(angle) * 390 + jitter(region.region_id, 34);
      y = Math.sin(angle) * 205 + jitter(region.slug, 22);
    } else {
      const columns = Math.ceil(Math.sqrt(count));
      const rows = Math.ceil(count / columns);
      x = ((index % columns) - (columns - 1) / 2) * 410 + jitter(region.region_id, 26);
      y = (Math.floor(index / columns) - (rows - 1) / 2) * 245 + jitter(region.slug, 18);
    }

    const height = narrowLayout
      ? kind === 'device'
        ? 140
        : kind === 'virtual'
          ? 150
          : 160
      : kind === 'device'
        ? 176
        : kind === 'virtual'
          ? 188
          : 230;
    const saved = savedLayout?.regions.find((item) => item.region_id === region.region_id);
    if (saved !== undefined) {
      x = saved.x;
      y = saved.y;
    }
    placements.set(region.region_id, {
      region,
      x,
      y,
      rx: narrowLayout ? 118 : kind === 'device' ? 142 : 150,
      ry: narrowLayout ? 56 : kind === 'device' ? 70 : 76,
      height,
    });
  });
}

function clearLayer(layer: Container | null): void {
  if (layer === null) return;
  for (const child of [...layer.children]) child.destroy({ children: true });
}

function rebuildRegions(): void {
  if (regionLayer === null) return;
  clearLayer(regionLayer);
  regionVisuals.clear();

  for (const placement of placements.values()) {
    const selected = state.selectedRegionId === placement.region.region_id;
    const container = new Container();
    const platform = new Graphics();
    drawPlatform(platform, placement, selected);

    const building = new Graphics();
    buildingFor(placement, building);
    container.addChild(platform, building);

    const hit = new Graphics()
      .poly(diamond(placement.x, placement.y + 20, placement.rx + 18, placement.ry + 18))
      .fill({ color: 0x000000, alpha: 0.001 });
    hit.eventMode = 'static';
    hit.cursor = 'grab';
    hit.on('pointerdown', (event) => {
      draggingRegionId = placement.region.region_id;
      pointerDown = false;
      pointerMoved = false;
      event.stopPropagation();
    });
    hit.on('pointerover', () => {
      hoverRegionId = placement.region.region_id;
      container.scale.set(1.018);
      if (labelVisual !== undefined) labelVisual.alpha = 1;
    });
    hit.on('pointerout', () => {
      if (hoverRegionId === placement.region.region_id) hoverRegionId = null;
      container.scale.set(1);
      if (labelVisual !== undefined) labelVisual.alpha = 0.9;
    });
    hit.on('pointertap', () => {
      if (!pointerMoved) worldStore.selectRegion(placement.region.region_id);
    });
    container.addChild(hit);

    const labelVisual = drawRegionLabel(placement, selected);
    container.addChild(labelVisual);
    regionLayer.addChild(container);
    regionVisuals.set(placement.region.region_id, { placement, container, label: labelVisual });
  }

  // Agents with no region are real projection objects too. They stand on an explicit standby
  // pad instead of disappearing or being drawn as if they were inside a building.
  const unassigned = state.view?.world.agents.filter((agent) => agent.region_id === null) ?? [];
  if (unassigned.length > 0) {
    const padY = standbyY();
    const pad = new Graphics()
      .ellipse(0, padY + 20, 118, 28)
      .fill({ color: PALETTE.cyan, alpha: 0.035 })
      .poly(diamond(0, padY + 14, 108, 32))
      .fill({ color: 0x0b252c, alpha: 0.82 })
      .stroke({ width: 1, color: PALETTE.platformEdge, alpha: 0.35 });
    const text = new Text({
      text: '未进入区域 · 待命',
      style: {
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 9,
        fill: PALETTE.faint,
      },
    });
    text.anchor.set(0.5, 0);
    text.x = 0;
    text.y = padY + 36;
    regionLayer.addChild(pad, text);
  }
}

function standbyY(): number {
  if (!narrowLayout) return 330;
  const maxRegionY = Math.max(
    0,
    ...[...placements.values()].map((placement) => placement.y + placement.ry),
  );
  return maxRegionY + 180;
}

function agentAnchor(
  agent: Agent,
  indexInRegion: number,
  totalInRegion: number,
): { x: number; y: number } {
  if (agent.region_id === null) {
    const agents = state.view?.world.agents ?? [];
    const withoutRegion = agents.filter((item) => item.region_id === null);
    const index = withoutRegion.findIndex(
      (item) => item.agent_instance_id === agent.agent_instance_id,
    );
    return {
      x: -((withoutRegion.length - 1) * 58) / 2 + index * 58,
      y: standbyY(),
    };
  }
  const placement = placements.get(agent.region_id);
  if (placement === undefined) return { x: 0, y: 0 };

  const slots = Math.max(1, totalInRegion);
  const spread = Math.min(150, 58 + slots * 24);
  const slot = indexInRegion - (slots - 1) / 2;
  return {
    x: placement.x + slot * (spread / Math.max(1, slots - 1 || 1)),
    y: placement.y + placement.ry * 0.72 + 12,
  };
}

function drawAgentBody(visual: AgentVisual, activity: AgentActivity): void {
  const colour = ACTIVITY_COLOUR[activity] ?? PALETTE.dim;
  const body = visual.body;
  body.clear();

  body.ellipse(0, 18, 13, 5).fill({ color: PALETTE.shadow, alpha: 0.55 });
  body.roundRect(-8, -8, 16, 25, 7).fill({ color: 0x0c252c, alpha: 1 }).stroke({
    width: 1.2,
    color: colour,
    alpha: 0.75,
  });
  body.circle(0, -15, 7).fill({ color: 0x11333b, alpha: 1 }).stroke({
    width: 1.2,
    color: colour,
    alpha: 0.9,
  });
  body.moveTo(-4, -15).lineTo(4, -15).stroke({ width: 1.6, color: colour, alpha: 0.95 });
  body.roundRect(-6, 2, 12, 8, 3).fill({ color: colour, alpha: 0.28 });
  body.circle(0, -23, 2.2).fill({ color: colour, alpha: 0.9 });

  visual.ring
    .clear()
    .ellipse(0, 15, 16, 6)
    .stroke({ width: 1.2, color: colour, alpha: visual.selected ? 0.85 : 0.3 });
  if (visual.selected) {
    visual.ring.ellipse(0, 15, 21, 8).stroke({ width: 1, color: PALETTE.mint, alpha: 0.45 });
  }
}

function drawAgentTag(agent: Agent, selected: boolean): Container {
  const container = new Container();
  const text = new Text({
    text: agent.display_name,
    style: {
      fontFamily: 'Inter, "PingFang SC", "Microsoft YaHei", sans-serif',
      fontSize: 10.5,
      fontWeight: '600',
      fill: selected ? PALETTE.text : PALETTE.dim,
    },
  });
  const width = text.width + 18;
  const background = new Graphics()
    .roundRect(-width / 2, -8, width, 17, 6)
    .fill({ color: 0x06151a, alpha: selected ? 0.92 : 0.72 })
    .stroke({ width: 1, color: selected ? PALETTE.mint : 0x2f5c61, alpha: selected ? 0.7 : 0.3 });
  text.anchor.set(0.5, 0.5);
  text.y = 0.5;
  container.addChild(background, text);
  container.y = -44;
  container.alpha = selected ? 1 : 0.72;
  return container;
}

function createAgentVisual(agent: Agent, x: number, y: number): AgentVisual {
  const container = new Container();
  container.x = x;
  container.y = y;
  container.scale.set(1.18);

  const ring = new Graphics();
  const body = new Graphics();
  container.addChild(ring, body);

  const tag = drawAgentTag(agent, false);
  container.addChild(tag);

  const hit = new Graphics()
    .roundRect(-16, -38, 32, 58, 10)
    .fill({ color: 0x000000, alpha: 0.001 });
  hit.eventMode = 'static';
  hit.cursor = 'pointer';
  hit.on('pointerover', () => {
    hoverAgentId = agent.agent_instance_id;
    tag.alpha = 1;
    container.scale.set(1.28);
  });
  hit.on('pointerout', () => {
    if (hoverAgentId === agent.agent_instance_id) hoverAgentId = null;
    tag.alpha = agentVisuals.get(agent.agent_instance_id)?.selected ? 1 : 0.72;
    container.scale.set(1.18);
  });
  hit.on('pointertap', () => {
    if (pointerMoved) return;
    if (agent.region_id !== null) worldStore.selectRegion(null);
    worldStore.selectAgent(agent.agent_instance_id);
  });
  container.addChild(hit);

  const visual: AgentVisual = {
    container,
    body,
    tag,
    ring,
    activity: agent.activity,
    selected: false,
    targetX: x,
    targetY: y,
    phase: ((hash(agent.agent_instance_id) % 1000) / 1000) * Math.PI * 2,
  };
  drawAgentBody(visual, agent.activity);
  agentLayer?.addChild(container);
  return visual;
}

function syncAgents(): void {
  if (agentLayer === null || state.view === null) return;
  const agents = state.view.world.agents;
  const perRegion = new Map<string, Agent[]>();
  for (const agent of agents) {
    const key = agent.region_id ?? '__unassigned__';
    perRegion.set(key, [...(perRegion.get(key) ?? []), agent]);
  }

  const seen = new Set<string>();
  for (const agent of agents) {
    seen.add(agent.agent_instance_id);
    const group = perRegion.get(agent.region_id ?? '__unassigned__') ?? [];
    const index = group.findIndex((item) => item.agent_instance_id === agent.agent_instance_id);
    const anchor = agentAnchor(agent, index, group.length);
    let visual = agentVisuals.get(agent.agent_instance_id);
    if (visual === undefined) {
      visual = createAgentVisual(agent, anchor.x, anchor.y);
      agentVisuals.set(agent.agent_instance_id, visual);
    }

    visual.targetX = anchor.x;
    visual.targetY = anchor.y;
    visual.selected = state.selectedAgentId === agent.agent_instance_id;
    if (visual.activity !== agent.activity) {
      visual.activity = agent.activity;
      drawAgentBody(visual, agent.activity);
    }
    const tagText = visual.tag.children.find((child) => child instanceof Text) as Text | undefined;
    if (tagText !== undefined) tagText.text = agent.display_name;
    visual.tag.alpha = visual.selected ? 1 : hoverAgentId === agent.agent_instance_id ? 1 : 0.72;
  }

  for (const [id, visual] of [...agentVisuals.entries()]) {
    if (seen.has(id)) continue;
    visual.container.destroy({ children: true });
    agentVisuals.delete(id);
  }
}

function refreshSelection(): void {
  if (regionLayer === null) return;
  rebuildRegions();
  for (const [id, visual] of agentVisuals.entries()) {
    const selected = state.selectedAgentId === id;
    visual.selected = selected;
    visual.ring.clear();
    const colour = ACTIVITY_COLOUR[visual.activity] ?? PALETTE.dim;
    visual.ring
      .ellipse(0, 15, 16, 6)
      .stroke({ width: 1.2, color: colour, alpha: selected ? 0.85 : 0.3 });
    if (selected)
      visual.ring.ellipse(0, 15, 21, 8).stroke({ width: 1, color: PALETTE.mint, alpha: 0.45 });
    visual.tag.alpha = selected ? 1 : 0.72;
  }
}

function rebuildLinks(view: ProjectionView): void {
  if (linkLayer === null || orbLayer === null) return;
  clearLayer(linkLayer);
  clearLayer(orbLayer);
  linkVisuals.length = 0;

  const seen = new Set<string>();
  for (const link of view.world.links) {
    const from = placements.get(link.from_region_id);
    const to = placements.get(link.to_region_id);
    if (from === undefined || to === undefined) continue;
    const key = `${link.from_region_id}>${link.to_region_id}:${link.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const x0 = from.x;
    const y0 = from.y - from.height + 8;
    const x1 = to.x;
    const y1 = to.y - to.height + 8;
    const cx = (x0 + x1) / 2;
    const cy = Math.min(y0, y1) - Math.max(70, Math.abs(x1 - x0) * 0.24);

    const curve = new Graphics()
      .moveTo(x0, y0)
      .quadraticCurveTo(cx, cy, x1, y1)
      .stroke({ width: 6, color: PALETTE.cyan, alpha: 0.035 })
      .moveTo(x0, y0)
      .quadraticCurveTo(cx, cy, x1, y1)
      .stroke({ width: 1.4, color: PALETTE.cyan, alpha: 0.44 });
    linkLayer.addChild(curve);

    const orb = new Container();
    const glow = new Graphics().circle(0, 0, 13).fill({ color: PALETTE.mint, alpha: 0.13 });
    const core = new Graphics().circle(0, 0, 4.2).fill({ color: PALETTE.mint, alpha: 1 });
    orb.addChild(glow, core);
    orbLayer.addChild(orb);

    linkVisuals.push({
      x0,
      y0,
      cx,
      cy,
      x1,
      y1,
      orb,
      t: (hash(key) % 1000) / 1000,
      speed: 0.00012 + (hash(key) % 7) * 0.000012,
    });
  }
}

function syncScene(): void {
  if (app === null || !ready || disposed) return;
  const view = state.view;
  if (view === null) return;

  const detailSignature = view.world.regions
    .map(
      (region) =>
        `${region.region_id}:${region.health}:${region.state}:${region.running_tasks}:${region.worker_count}:${region.observer_count}`,
    )
    .join('|');
  const regionSet = view.world.regions
    .map((region) => region.region_id)
    .sort()
    .join(',');
  const structuralChange = regionSet !== regionSetSignature;

  if (structuralChange) {
    layout(view.world.regions);
    regionSetSignature = regionSet;
  }
  if (structuralChange || detailSignature !== fittedSignature) {
    rebuildRegions();
    fittedSignature = detailSignature;
  }
  if (structuralChange) {
    // A new/removed region changes the world's bounds; reveal the whole world again. Ordinary
    // health/count changes never move the operator's camera.
    fitView();
  }

  syncAgents();
  rebuildLinksIfLinksChanged(view);
  updateLayoutEvidence();
}

let linksSignature = '';
function rebuildLinksIfLinksChanged(view: ProjectionView): void {
  const signature = view.world.links
    .map((link) => `${link.from_region_id}>${link.to_region_id}:${link.kind}`)
    .join('|');
  if (signature === linksSignature) return;
  linksSignature = signature;
  rebuildLinks(view);
}

function drawGrid(): void {
  if (gridLayer === null) return;
  clearLayer(gridLayer);
  const g = new Graphics();
  const extent = 2600;
  const step = 120;
  for (let c = -extent; c <= extent; c += step) {
    g.moveTo(-extent, -extent * 0.5 + c)
      .lineTo(extent, extent * 0.5 + c)
      .stroke({ width: 1, color: PALETTE.grid, alpha: 0.055 });
    g.moveTo(-extent, extent * 0.5 + c)
      .lineTo(extent, -extent * 0.5 + c)
      .stroke({ width: 1, color: PALETTE.grid, alpha: 0.055 });
  }

  // Distant terrain shards give the plane depth without claiming to be regions. They carry no
  // labels, no health and no interaction; the eye reads them as landscape, not runtime state.
  const shards = [
    { x: -760, y: 150, s: 1 },
    { x: 720, y: -180, s: 0.8 },
    { x: 600, y: 330, s: 0.62 },
    { x: -580, y: -260, s: 0.7 },
    { x: 900, y: 90, s: 0.5 },
    { x: -930, y: -40, s: 0.46 },
  ];
  for (const shard of shards) {
    const { x, y, s } = shard;
    g.ellipse(x, y + 12, 82 * s, 18 * s).fill({ color: PALETTE.shadow, alpha: 0.34 });
    g.poly(diamond(x, y, 64 * s, 24 * s))
      .fill({ color: 0x0a232a, alpha: 0.5 })
      .stroke({ width: 1, color: PALETTE.platformEdge, alpha: 0.16 });
    g.poly([
      x - 13 * s,
      y,
      x,
      y - 30 * s,
      x + 14 * s,
      y - 4 * s,
      x + 8 * s,
      y + 7 * s,
      x - 6 * s,
      y + 7 * s,
    ])
      .fill({ color: 0x16373d, alpha: 0.6 })
      .stroke({ width: 1, color: PALETTE.ice, alpha: 0.08 });
  }
  g.ellipse(0, 30, 780, 330).stroke({ width: 1, color: PALETTE.grid, alpha: 0.055 });
  gridLayer.addChild(g);
}

function applyCamera(): void {
  if (camera === null) return;
  camera.scale.set(scale);
  camera.position.set(offsetX, offsetY);
  // Read-only test hooks: the acceptance script proves wheel zoom and drag pan actually changed
  // the camera instead of only producing a different animation frame.
  if (host.value !== null) {
    host.value.dataset.zoom = scale.toFixed(3);
    host.value.dataset.camera = `${Math.round(offsetX)},${Math.round(offsetY)}`;
  }
}

function fitView(): void {
  if (app === null || !ready || placements.size === 0) return;
  const width = app.screen.width;
  const height = app.screen.height;
  const values = [...placements.values()];
  const minX = Math.min(...values.map((placement) => placement.x - placement.rx)) - 80;
  const maxX = Math.max(...values.map((placement) => placement.x + placement.rx)) + 80;
  const minY = Math.min(...values.map((placement) => placement.y - placement.height - 80)) - 70;
  const hasStandby = (state.view?.world.agents ?? []).some((agent) => agent.region_id === null);
  const maxY =
    Math.max(
      ...values.map((placement) => placement.y + placement.ry),
      hasStandby ? standbyY() + 40 : Number.NEGATIVE_INFINITY,
    ) + 110;
  const worldW = Math.max(1, maxX - minX);
  const worldH = Math.max(1, maxY - minY);
  const usableH = Math.max(300, height - 130);
  scale = clamp(
    Math.min(width / worldW, usableH / worldH, narrowLayout ? 1.02 : 1.08),
    narrowLayout ? 0.58 : 0.45,
    1.18,
  );
  offsetX = width / 2 - ((minX + maxX) / 2) * scale;
  offsetY = 72 + usableH / 2 - ((minY + maxY) / 2) * scale;
  userMovedCamera = false;
  applyCamera();
}

function zoomAt(factor: number, anchor?: { x: number; y: number }): void {
  if (app === null) return;
  const point = anchor ?? { x: app.screen.width / 2, y: app.screen.height / 2 };
  const next = clamp(scale * factor, 0.42, 2.4);
  if (next === scale) return;
  const worldX = (point.x - offsetX) / scale;
  const worldY = (point.y - offsetY) / scale;
  scale = next;
  offsetX = point.x - worldX * scale;
  offsetY = point.y - worldY * scale;
  userMovedCamera = true;
  applyCamera();
}

function zoomIn(): void {
  zoomAt(1.22);
  scheduleLayoutSave();
}

function zoomOut(): void {
  zoomAt(1 / 1.22);
  scheduleLayoutSave();
}

function resetView(): void {
  fitView();
}

defineExpose({ fitView, zoomIn, zoomOut });

function tick(now: number): void {
  if (disposed) return;
  const delta = lastTick === 0 ? 16 : Math.min(40, now - lastTick);
  lastTick = now;
  const reduce = state.reduceMotion;

  for (const visual of agentVisuals.values()) {
    if (reduce) {
      visual.container.x = visual.targetX;
      visual.container.y = visual.targetY;
      visual.body.y = 0;
    } else {
      visual.container.x += (visual.targetX - visual.container.x) * 0.12;
      visual.container.y += (visual.targetY - visual.container.y) * 0.12;
      visual.body.y = ANIMATED_ACTIVITIES.has(visual.activity)
        ? Math.sin(now / 540 + visual.phase) * 1.6
        : 0;
    }
  }

  for (const link of linkVisuals) {
    if (!reduce) link.t = (link.t + delta * link.speed) % 1;
    const t = reduce ? 0.5 : link.t;
    const mt = 1 - t;
    const x = mt * mt * link.x0 + 2 * mt * t * link.cx + t * t * link.x1;
    const y = mt * mt * link.y0 + 2 * mt * t * link.cy + t * t * link.y1;
    link.orb.x = x;
    link.orb.y = y;
    link.orb.alpha = reduce ? 0.55 : 0.75 + Math.sin(now / 420 + t * 6) * 0.2;
  }

  animationFrame = requestAnimationFrame(tick);
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  pointerDown = draggingRegionId === null;
  pointerMoved = false;
  lastPointerX = event.clientX;
  lastPointerY = event.clientY;
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
}

function onPointerMove(event: PointerEvent): void {
  if (!pointerDown && draggingRegionId === null) return;
  const dx = event.clientX - lastPointerX;
  const dy = event.clientY - lastPointerY;
  if (Math.abs(dx) + Math.abs(dy) > 3) pointerMoved = true;
  lastPointerX = event.clientX;
  lastPointerY = event.clientY;
  if (draggingRegionId !== null) {
    const placement = placements.get(draggingRegionId);
    if (placement !== undefined) {
      placement.x += dx / scale;
      placement.y += dy / scale;
      const visual = regionVisuals.get(draggingRegionId);
      if (visual !== undefined) {
        visual.container.x += dx / scale;
        visual.container.y += dy / scale;
      }
      syncAgents();
      updateLayoutEvidence();
    }
    return;
  }
  offsetX += dx;
  offsetY += dy;
  userMovedCamera = true;
  applyCamera();
}

function onPointerUp(event: PointerEvent): void {
  const wasDraggingRegion = draggingRegionId !== null;
  draggingRegionId = null;
  pointerDown = false;
  if (pointerMoved && state.view !== null) {
    if (wasDraggingRegion) rebuildLinks(state.view);
    scheduleLayoutSave();
  }
  (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
}

function onWheel(event: WheelEvent): void {
  event.preventDefault();
  if (app === null) return;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  zoomAt(Math.exp(-event.deltaY * 0.0011), {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  });
  scheduleLayoutSave();
}

function installCanvasCompatibleWhiteTexture(): void {
  if (Texture.WHITE.source.resource instanceof HTMLCanvasElement) return;
  // Pixi 8.23's BufferImageSource works on the GPU, but Canvas text requires an image/canvas
  // resource for createPattern. Keep the public Texture API and provide the equivalent white pixel.
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Canvas2D is required for world labels');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 1, 1);
  GraphicsContext.defaultFillStyle.matrix = new Matrix();
  Texture.WHITE = Texture.from(canvas) as typeof Texture.WHITE;
}

onMounted(async () => {
  if (host.value === null) return;
  app = new Application();
  try {
    installCanvasCompatibleWhiteTexture();
    await app.init({
      backgroundAlpha: 0,
      antialias: true,
      resolution: Math.min(window.devicePixelRatio, 2),
      autoDensity: true,
    });
  } catch (error) {
    console.error('World canvas initialization failed', error);
    app = null;
    canvasFailed.value = true;
    return;
  }
  ready = true;
  host.value.appendChild(app.canvas);

  camera = new Container();
  app.stage.addChild(camera);
  gridLayer = new Container();
  linkLayer = new Container();
  regionLayer = new Container();
  agentLayer = new Container();
  orbLayer = new Container();
  camera.addChild(gridLayer, linkLayer, regionLayer, agentLayer, orbLayer);
  drawGrid();

  const canvas = app.canvas;
  canvas.style.touchAction = 'none';
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  resizeObserver = new ResizeObserver(() => {
    if (app === null || host.value === null) return;
    const width = Math.max(1, Math.round(host.value.clientWidth));
    const height = Math.max(1, Math.round(host.value.clientHeight));
    if (app.screen.width === width && app.screen.height === height) return;
    app.renderer.resize(width, height);
    if (width < 620 !== narrowLayout) {
      regionSetSignature = '';
      fittedSignature = '';
      syncScene();
    } else if (!userMovedCamera) {
      fitView();
    }
  });
  resizeObserver.observe(host.value);
  app.renderer.resize(Math.max(1, host.value.clientWidth), Math.max(1, host.value.clientHeight));
  syncScene();
  updateLayoutEvidence();
  void loadSavedLayout();
  animationFrame = requestAnimationFrame(tick);
});

watch(
  () => [state.view?.as_of_sequence, state.user?.id],
  ([, principal], previous) => {
    if (principal !== previous?.[1] && principal !== undefined) void loadSavedLayout();
    else syncScene();
  },
);
watch(
  () => [state.selectedRegionId, state.selectedAgentId],
  () => refreshSelection(),
);
watch(
  () => state.reduceMotion,
  () => {
    if (state.reduceMotion) {
      for (const visual of agentVisuals.values()) {
        visual.container.x = visual.targetX;
        visual.container.y = visual.targetY;
        visual.body.y = 0;
      }
    }
  },
);

onBeforeUnmount(() => {
  disposed = true;
  if (layoutSaveTimer !== null) {
    clearTimeout(layoutSaveTimer);
    layoutSaveTimer = null;
    void saveCurrentLayout();
  }
  if (animationFrame !== null) cancelAnimationFrame(animationFrame);
  animationFrame = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  const canvas = app?.canvas;
  canvas?.removeEventListener('pointerdown', onPointerDown);
  canvas?.removeEventListener('pointermove', onPointerMove);
  canvas?.removeEventListener('pointerup', onPointerUp);
  canvas?.removeEventListener('pointercancel', onPointerUp);
  canvas?.removeEventListener('wheel', onWheel);
  app?.destroy(true, { children: true });
  app = null;
});
</script>

<template>
  <div class="scene" :class="{ 'list-mode': state.listMode, 'with-dock': dockOpen }">
    <div v-if="state.listMode" class="list p-scroll">
      <div class="list-inner">
        <header class="list-head">
          <p class="eyebrow p-mono">WORLD PROJECTION · LIST</p>
          <h2>世界对象</h2>
          <p>同一份投影的可访问视图。对象选择、权限和详情与地图一致。</p>
        </header>

        <div v-if="visibleRegions.length === 0" class="list-empty">
          还没有区域。到「创建」面板创建第一个区域。
        </div>

        <article
          v-for="region in visibleRegions"
          :key="region.region_id"
          class="row region"
          :class="{ selected: state.selectedRegionId === region.region_id }"
          tabindex="0"
          role="button"
          @click="worldStore.selectRegion(region.region_id)"
          @keydown.enter="worldStore.selectRegion(region.region_id)"
        >
          <div class="row-main">
            <h3>{{ region.display_name }}</h3>
            <p class="row-meta p-mono">
              {{ region.slug }} · {{ label(region.kind) }} · {{ label(region.state) }}
            </p>
          </div>
          <div class="row-stats">
            <span class="list-chip">
              <i
                :style="{ background: hexColour(healthColour(region.health)) }"
                aria-hidden="true"
              ></i>
              {{ label(region.health) }}
            </span>
            <span class="list-chip p-mono"
              >{{ region.worker_count }} 执行 / {{ region.observer_count }} 观察</span
            >
            <span class="list-chip p-mono">{{ region.running_tasks }} 任务</span>
          </div>
        </article>

        <h3 class="list-section">智能体</h3>
        <div
          v-for="agent in state.view?.world.agents ?? []"
          :key="agent.agent_instance_id"
          class="row agent"
          :class="{ selected: state.selectedAgentId === agent.agent_instance_id }"
          tabindex="0"
          role="button"
          @click="worldStore.selectAgent(agent.agent_instance_id)"
          @keydown.enter="worldStore.selectAgent(agent.agent_instance_id)"
        >
          <div class="agent-main">
            <span
              class="activity-dot"
              :style="{ background: hexColour(ACTIVITY_COLOUR[agent.activity] ?? PALETTE.dim) }"
              aria-hidden="true"
            ></span>
            <div>
              <h3>
                {{ agent.display_name }} <span class="faint">· {{ label(agent.role) }}</span>
              </h3>
              <p class="row-meta">
                {{ agent.task_title ?? '无任务'
                }}<span v-if="agent.current_step"> · {{ agent.current_step }}</span>
              </p>
            </div>
          </div>
          <span class="list-chip">{{ label(agent.activity) }}</span>
        </div>
      </div>
    </div>

    <div v-show="!state.listMode" ref="host" class="scene-canvas" aria-hidden="true"></div>
    <div v-if="!state.listMode" class="scene-vignette" aria-hidden="true"></div>

    <div v-if="!state.listMode" class="zoom-cluster" role="group" aria-label="地图缩放">
      <button class="zoom-btn" title="放大" aria-label="放大" @click="zoomIn">
        <span aria-hidden="true">+</span>
      </button>
      <button class="zoom-btn" title="缩小" aria-label="缩小" @click="zoomOut">
        <span aria-hidden="true">−</span>
      </button>
      <button class="zoom-btn fit" title="适应世界" aria-label="适应世界" @click="resetView">
        <span aria-hidden="true">⌖</span>
      </button>
    </div>

    <div v-if="!state.listMode" class="scene-legend" role="note">
      <span><i class="legend-building" aria-hidden="true"></i>建筑 = 区域</span>
      <span><i class="legend-agent" aria-hidden="true"></i>角色 = 智能体</span>
      <span><i class="legend-link" aria-hidden="true"></i>光线 = 真实跨区在场</span>
    </div>

    <div v-if="!hasRegions && !state.listMode" class="scene-empty">
      <p class="eyebrow">WORLD PROJECTION · EMPTY</p>
      <h2>世界还没有区域</h2>
      <p>投影已连接。创建第一个区域后，建筑、角色和跨区光线会从这里长出来。</p>
      <button class="empty-action" @click="worldStore.toggleCreator()">打开区域创造区</button>
    </div>

    <p v-if="canvasFailed && !state.listMode" class="scene-fallback" role="status">
      浏览器未能启动 WebGL 画布。世界投影仍然可用；请刷新或使用正式列表视图。
    </p>

    <p v-if="!state.listMode && layoutStatus !== 'idle'" class="layout-status" role="status">
      {{
        layoutStatus === 'saving'
          ? '保存中'
          : layoutStatus === 'saved'
            ? '布局已保存'
            : '布局保存失败'
      }}
    </p>

    <p v-if="!state.listMode" class="scene-readout p-mono" aria-hidden="true">
      {{ regionCount }} REGIONS · {{ agentCount }} AGENTS
    </p>
  </div>
</template>

<style scoped>
.scene {
  position: absolute;
  inset: 0;
  overflow: hidden;
  cursor: grab;
}

.scene:active {
  cursor: grabbing;
}

.scene.list-mode {
  cursor: default;
}

.scene-canvas {
  position: absolute;
  inset: 0;
}

.list {
  position: absolute;
  inset: 0;
  z-index: 4;
  padding: 78px 24px 28px;
  transition: padding-right 180ms ease;
  background:
    radial-gradient(70% 50% at 50% 0%, rgba(85, 230, 176, 0.05), transparent 70%),
    rgba(4, 14, 18, 0.97);
}

.list-inner {
  width: min(920px, 100%);
  margin: 0 auto;
  display: grid;
  gap: 10px;
  padding-bottom: 30px;
}

.list-head {
  margin: 4px 0 10px;
}

.list-head .eyebrow {
  margin: 0 0 6px;
  color: var(--p-mint);
  font-size: 9px;
  letter-spacing: 0.16em;
}

.list-head h2 {
  margin: 0;
  font-size: 22px;
  letter-spacing: -0.01em;
}

.list-head p:last-child {
  margin: 5px 0 0;
  color: var(--p-dim);
  font-size: 12px;
}

.list-section {
  margin: 18px 0 2px;
  color: var(--p-faint);
  font-family: var(--p-mono);
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.list-empty {
  padding: 26px;
  border: 1px dashed rgba(139, 198, 203, 0.18);
  border-radius: 12px;
  color: var(--p-dim);
  text-align: center;
  font-size: 12px;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 13px 15px;
  border: 1px solid rgba(139, 198, 203, 0.14);
  border-radius: 11px;
  background: rgba(8, 27, 34, 0.72);
  cursor: pointer;
  transition:
    border-color 150ms ease,
    background 150ms ease;
}

.row:hover {
  border-color: rgba(85, 230, 176, 0.32);
  background: rgba(12, 38, 46, 0.82);
}

.row.selected {
  border-color: rgba(85, 230, 176, 0.55);
  background: rgba(13, 44, 49, 0.9);
}

.row h3 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
}

.row h3 .faint {
  color: var(--p-faint);
  font-weight: 400;
}

.row-meta {
  margin: 3px 0 0;
  color: var(--p-faint);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-main,
.agent-main {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 11px;
}

.row-stats {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.list-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 22px;
  padding: 2px 8px;
  border: 1px solid rgba(139, 198, 203, 0.16);
  border-radius: 999px;
  color: var(--p-dim);
  font-size: 10px;
  white-space: nowrap;
}

.list-chip i,
.activity-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
}

.scene-vignette {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(58% 52% at 50% 47%, rgba(85, 230, 176, 0.06), transparent 70%),
    radial-gradient(80% 70% at 50% 48%, transparent 60%, rgba(2, 7, 10, 0.45) 100%),
    linear-gradient(
      180deg,
      rgba(3, 9, 12, 0.22),
      transparent 22%,
      transparent 78%,
      rgba(2, 6, 9, 0.4)
    );
}

.zoom-cluster {
  position: absolute;
  right: 22px;
  bottom: 24px;
  display: grid;
  gap: 6px;
  z-index: 4;
}

.zoom-btn {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  padding: 0;
  border-radius: 9px;
  border: 1px solid rgba(139, 198, 203, 0.22);
  background: rgba(7, 20, 26, 0.76);
  color: var(--p-dim);
  font-size: 18px;
  line-height: 1;
  backdrop-filter: blur(10px);
  transition:
    color 150ms ease,
    border-color 150ms ease,
    background 150ms ease;
}

.zoom-btn:hover {
  color: var(--p-text);
  border-color: rgba(85, 230, 176, 0.55);
  background: rgba(15, 40, 46, 0.9);
}

.zoom-btn.fit {
  font-size: 15px;
}

.scene-legend {
  position: absolute;
  left: 22px;
  bottom: 24px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 7px 12px;
  border: 1px solid rgba(139, 198, 203, 0.14);
  border-radius: 999px;
  background: rgba(4, 14, 18, 0.62);
  color: var(--p-faint);
  font-size: 10.5px;
  letter-spacing: 0.02em;
  backdrop-filter: blur(10px);
}

.scene-legend span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}

.legend-building {
  width: 8px;
  height: 8px;
  display: inline-block;
  background: var(--p-mint);
  clip-path: polygon(50% 0, 100% 50%, 50% 100%, 0 50%);
}

.legend-agent {
  width: 7px;
  height: 9px;
  display: inline-block;
  border-radius: 4px 4px 2px 2px;
  background: var(--p-cyan);
}

.legend-link {
  width: 16px;
  height: 1px;
  display: inline-block;
  background: linear-gradient(90deg, transparent, var(--p-mint), transparent);
}

.scene-empty {
  position: absolute;
  left: 50%;
  top: 50%;
  z-index: 5;
  width: min(420px, calc(100vw - 40px));
  transform: translate(-50%, -50%);
  text-align: center;
  padding: 26px;
  border: 1px solid rgba(139, 198, 203, 0.2);
  border-radius: 16px;
  background: rgba(6, 20, 26, 0.76);
  backdrop-filter: blur(18px);
}

.scene-empty .eyebrow {
  margin: 0 0 8px;
  color: var(--p-mint);
  font-family: var(--p-mono);
  font-size: 9.5px;
  letter-spacing: 0.16em;
}

.scene-empty h2 {
  margin: 0 0 6px;
  font-size: 20px;
  letter-spacing: -0.01em;
}

.scene-empty p {
  margin: 0 0 16px;
  color: var(--p-dim);
  font-size: 12.5px;
  line-height: 1.6;
}

.empty-action {
  border: 1px solid rgba(85, 230, 176, 0.45);
  background: rgba(85, 230, 176, 0.12);
  color: var(--p-mint);
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 12.5px;
}

.empty-action:hover {
  background: rgba(85, 230, 176, 0.2);
}

.scene-fallback {
  position: absolute;
  left: 50%;
  top: 76px;
  transform: translateX(-50%);
  z-index: 6;
  max-width: 520px;
  margin: 0;
  padding: 8px 12px;
  border: 1px solid rgba(245, 185, 92, 0.35);
  border-radius: 8px;
  background: rgba(35, 27, 13, 0.9);
  color: var(--p-amber);
  font-size: 11.5px;
}

.layout-status {
  position: absolute;
  right: 24px;
  top: 96px;
  z-index: 4;
  margin: 0;
  padding: 5px 9px;
  border: 1px solid rgba(139, 198, 203, 0.14);
  border-radius: 7px;
  background: rgba(4, 14, 18, 0.75);
  color: var(--p-dim);
  font-size: 10px;
}

.scene-readout {
  position: absolute;
  right: 24px;
  top: 78px;
  z-index: 3;
  margin: 0;
  color: rgba(168, 216, 224, 0.4);
  font-size: 9px;
  letter-spacing: 0.14em;
  pointer-events: none;
}

@media (min-width: 900px) {
  .scene.with-dock .list {
    padding-right: 460px;
  }
}

@media (max-width: 760px) {
  .scene-legend {
    left: 12px;
    bottom: 12px;
    max-width: calc(100vw - 70px);
    overflow: hidden;
    gap: 10px;
    padding: 6px 9px;
    font-size: 9.5px;
  }

  .scene-legend span:nth-child(3) {
    display: none;
  }

  .zoom-cluster {
    right: 12px;
    bottom: 12px;
  }

  .scene-readout {
    display: none;
  }

  .list {
    padding: 118px 12px 18px;
  }

  .row {
    align-items: flex-start;
    flex-direction: column;
    gap: 9px;
  }

  .row-stats {
    justify-content: flex-start;
  }

  .row-meta {
    white-space: normal;
  }
}
</style>
