/**
 * Rooftop work panels.
 *
 * A region that is working gets a panel above its roof showing what it is doing. Two halves:
 *
 *  - a scrolling ticker of the real text the server has for that region — an agent's current step,
 *    the task it is on, the messages in its stream. It scrolls because a working region is a
 *    running log, not a label.
 *  - a small animated workshop: a tool working a bench. The tool is not fixed. It is chosen from
 *    the real activity (reasoning, executing, verifying, waiting on an approval…) and it is
 *    re-drawn on a slow irregular cadence so it never looks like a looped gif.
 *
 * Nothing here invents activity. A region with no agents and no tasks gets no panel at all, and a
 * region whose only agent is asleep gets a panel that says so.
 */
import * as THREE from 'three';

/** What the server says a region is doing, reduced to what a panel can honestly show. */
export interface RegionWork {
  regionId: string;
  /** One line per thing the region is doing, newest first. Empty means nothing to show. */
  lines: string[];
  /** The strongest activity among the region's agents; drives the tool and the panel's colour. */
  activity: string;
  /** True when something is actually in progress, as opposed to idle or asleep. */
  busy: boolean;
  /** True when the region is waiting on a person. */
  waiting: boolean;
  /** True when the region has an agent that has stopped reporting. */
  stalled: boolean;
}

type Tool = 'hammer' | 'saw' | 'wrench' | 'brush' | 'probe' | 'hourglass' | 'zzz';

const TOOL_BY_ACTIVITY: Record<string, Tool> = {
  executing: 'hammer',
  reasoning: 'probe',
  verifying: 'saw',
  waiting_tool: 'wrench',
  waiting_approval: 'hourglass',
  queued: 'brush',
  blocked: 'hourglass',
  failed: 'wrench',
  result_unknown: 'probe',
  idle: 'brush',
  sleeping: 'zzz',
  paused: 'zzz',
  offline: 'zzz',
};

/** Deterministic generator, so a region's tool sequence is stable across reloads. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const TONE: Record<string, string> = {
  executing: '#0f9d8a',
  reasoning: '#2f7fd8',
  verifying: '#0f9d8a',
  waiting_tool: '#c47a12',
  waiting_approval: '#c47a12',
  queued: '#737c89',
  blocked: '#d23b5c',
  failed: '#d23b5c',
  result_unknown: '#d23b5c',
  idle: '#737c89',
  sleeping: '#9aa2ad',
  paused: '#9aa2ad',
  offline: '#9aa2ad',
};

export interface WorkPanel {
  sprite: THREE.Sprite;
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  /** Tool currently drawn, and when it was last changed. */
  tool: Tool;
  toolChangedAt: number;
  nextToolAt: number;
  /** Scroll offset of the ticker, in lines. */
  scroll: number;
  lastPaint: number;
  lastLines: string;
  seed: number;
  work: RegionWork;
}

const W = 512;
const H = 192;

/** Paint the whole panel. Called when the text or the tool changes, and for the ticker scroll. */
function paint(p: WorkPanel, time = 0): void {
  const g = p.canvas.getContext('2d');
  if (g === null) return;
  const { work } = p;
  const accent = work.stalled ? '#c47a12' : (TONE[work.activity] ?? '#737c89');

  g.clearRect(0, 0, W, H);

  // plate
  const r = 22;
  g.beginPath();
  g.moveTo(r + 6, 6);
  g.arcTo(W - 6, 6, W - 6, H - 34, r);
  g.arcTo(W - 6, H - 34, 6, H - 34, r);
  g.arcTo(6, H - 34, 6, 6, r);
  g.arcTo(6, 6, W - 6, 6, r);
  g.closePath();
  g.fillStyle = 'rgba(255,255,255,0.96)';
  g.fill();
  g.strokeStyle = accent;
  g.lineWidth = 4;
  g.stroke();

  // pointer
  g.beginPath();
  g.moveTo(W * 0.44, H - 34);
  g.lineTo(W * 0.5, H - 6);
  g.lineTo(W * 0.56, H - 34);
  g.closePath();
  g.fillStyle = 'rgba(255,255,255,0.96)';
  g.fill();
  g.strokeStyle = accent;
  g.stroke();

  // status strip along the left edge, so a working region is identifiable at a glance
  g.fillStyle = accent;
  g.fillRect(14, 18, 6, H - 68);

  // ---- the workshop: a bench and a tool ----
  const bx = W - 148;
  const by = 26;
  drawBench(g, bx, by);
  // one stroke per 0.9s, offset per region so the panels are not all in step
  const swing = (((time * 1.1 + (p.seed % 100) / 100) % 1) + 1) % 1;
  drawTool(g, p.tool, bx, by, accent, swing);

  // ---- the ticker ----
  const clipX = 30;
  const clipY = 16;
  const clipW = W - 190;
  const clipH = H - 62;
  g.save();
  g.beginPath();
  g.rect(clipX, clipY, clipW, clipH);
  g.clip();

  const lineH = 30;
  // De-duplicate: the same text can arrive from an agent's step, its task title and its message
  // stream, and a ticker that repeats one line looks broken rather than busy.
  const seen = new Set<string>();
  const lines = work.lines.filter((l) => {
    const t = l.trim();
    if (t.length === 0 || seen.has(t)) return false;
    seen.add(t);
    return true;
  });
  if (lines.length === 0) lines.push(work.busy ? '工作中' : '空闲');
  // A single line has nothing to scroll: it would just repeat forever. Show it once, still.
  const still = lines.length === 1;
  const total = lines.length * lineH;
  // wrap around, so a short log still scrolls
  const offset = still ? 0 : p.scroll % Math.max(1, total);
  g.font = '600 21px "HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
  g.textBaseline = 'middle';
  const rows = still ? 1 : lines.length + Math.ceil(clipH / lineH) + 1;
  for (let i = 0; i < rows; i += 1) {
    const line = lines[i % lines.length] ?? '';
    const y = clipY + i * lineH - offset + lineH / 2;
    if (y < clipY - lineH || y > clipY + clipH + lineH) continue;
    // fade at the top and bottom edges
    const edge = Math.min(1, (y - clipY) / 26, (clipY + clipH - y) / 26);
    g.globalAlpha = Math.max(0, Math.min(1, edge));
    g.fillStyle = i % lines.length === 0 ? '#1b1f26' : '#4a525e';
    g.fillText(line, clipX + 4, y, clipW - 12);
  }
  g.restore();
  g.globalAlpha = 1;

  p.texture.needsUpdate = true;
}

function drawBench(g: CanvasRenderingContext2D, x: number, y: number): void {
  // bench top
  g.fillStyle = '#b98f62';
  g.fillRect(x, y + 62, 118, 12);
  g.fillStyle = '#8a6a4a';
  g.fillRect(x + 8, y + 74, 10, 30);
  g.fillRect(x + 100, y + 74, 10, 30);
  // a workpiece on the bench
  g.fillStyle = '#e0c9a6';
  g.fillRect(x + 34, y + 46, 50, 16);
}

function drawTool(
  g: CanvasRenderingContext2D,
  tool: Tool,
  x: number,
  y: number,
  accent: string,
  swing: number,
): void {
  g.save();
  // The tool works the bench: it lifts and strikes on a cycle. `swing` runs 0..1 over one stroke,
  // and a quick down-stroke then a slower lift reads as a blow rather than a wobble.
  const stroke = swing < 0.3 ? swing / 0.3 : 1 - (swing - 0.3) / 0.7;
  const lift = tool === 'hourglass' || tool === 'zzz' ? 0 : stroke * 0.5;
  g.translate(x + 59, y + 44 - lift * 14);
  switch (tool) {
    case 'hammer': {
      g.rotate(-0.5);
      g.fillStyle = '#6b4a32';
      g.fillRect(-4, -4, 8, 44);
      g.fillStyle = '#4a525e';
      g.fillRect(-16, -18, 32, 16);
      break;
    }
    case 'saw': {
      g.rotate(-0.28);
      g.fillStyle = '#9aa2ad';
      g.beginPath();
      g.moveTo(-30, -6);
      g.lineTo(30, -6);
      g.lineTo(30, 6);
      g.lineTo(-30, 10);
      g.closePath();
      g.fill();
      g.fillStyle = '#6b4a32';
      g.fillRect(26, -10, 14, 22);
      break;
    }
    case 'wrench': {
      g.rotate(-0.7);
      g.fillStyle = '#4a525e';
      g.fillRect(-4, -8, 8, 46);
      g.beginPath();
      g.arc(0, -14, 12, 0.6, Math.PI * 2 - 0.6);
      g.lineTo(0, -14);
      g.closePath();
      g.fill();
      break;
    }
    case 'brush': {
      g.rotate(-0.4);
      g.fillStyle = '#6b4a32';
      g.fillRect(-3, -4, 6, 40);
      g.fillStyle = accent;
      g.fillRect(-9, -18, 18, 16);
      break;
    }
    case 'probe': {
      g.rotate(-0.9);
      g.fillStyle = '#4a525e';
      g.fillRect(-3, -6, 6, 40);
      g.beginPath();
      g.arc(0, -10, 9, 0, Math.PI * 2);
      g.fillStyle = accent;
      g.fill();
      break;
    }
    case 'hourglass': {
      g.fillStyle = '#4a525e';
      g.fillRect(-14, -20, 28, 5);
      g.fillRect(-14, 22, 28, 5);
      g.fillStyle = accent;
      g.beginPath();
      g.moveTo(-11, -15);
      g.lineTo(11, -15);
      g.lineTo(0, 2);
      g.closePath();
      g.fill();
      g.beginPath();
      g.moveTo(-11, 22);
      g.lineTo(11, 22);
      g.lineTo(0, 6);
      g.closePath();
      g.fill();
      break;
    }
    case 'zzz': {
      g.fillStyle = '#9aa2ad';
      g.font = '700 26px system-ui,sans-serif';
      g.textAlign = 'center';
      g.fillText('z z', 0, 6);
      break;
    }
  }
  g.restore();
}

/** Build a panel for a region. The caller positions it above the roof. */
export function buildWorkPanel(work: RegionWork): WorkPanel {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    }),
  );
  const seed = hash(work.regionId);
  const tool = TOOL_BY_ACTIVITY[work.activity] ?? 'brush';
  const panel: WorkPanel = {
    sprite,
    canvas,
    texture,
    tool,
    toolChangedAt: 0,
    nextToolAt: 0,
    scroll: 0,
    lastPaint: -1,
    lastLines: work.lines.join('\n'),
    seed,
    work,
  };
  paint(panel);
  return panel;
}

/** Update a panel from new server data. Repaints only when something visible changed. */
export function updateWorkPanel(p: WorkPanel, work: RegionWork): void {
  const key = work.lines.join('\n');
  const changed =
    key !== p.lastLines || work.activity !== p.work.activity || work.stalled !== p.work.stalled;
  p.work = work;
  if (!changed) return;
  p.lastLines = key;
  const next = TOOL_BY_ACTIVITY[work.activity] ?? 'brush';
  if (next !== p.tool) {
    p.tool = next;
    p.toolChangedAt = -1;
  }
  p.lastPaint = -1;
}

/**
 * Per-frame animation: the ticker scrolls and the tool is re-drawn now and then.
 *
 * The tool swap is deliberately irregular — the gap is drawn from a seeded generator each time, so
 * the sequence never lines up into a loop. A fixed interval reads as a repeating gif, which is
 * exactly what makes these panels feel fake.
 */
export function animateWorkPanel(p: WorkPanel, time: number, dt: number): void {
  const r = rng(p.seed + Math.floor(time * 0.37));
  if (p.nextToolAt === 0) {
    p.nextToolAt = time + 3 + r() * 5;
    p.toolChangedAt = time;
  }
  if (time >= p.nextToolAt) {
    // pick a different tool from the pool the current activity allows
    const pool: Tool[] =
      p.work.activity === 'executing'
        ? ['hammer', 'saw', 'wrench']
        : p.work.activity === 'reasoning'
          ? ['probe', 'brush', 'wrench']
          : p.work.activity === 'verifying'
            ? ['saw', 'probe', 'hammer']
            : p.work.activity === 'waiting_approval' || p.work.activity === 'waiting_tool'
              ? ['hourglass', 'wrench']
              : p.work.activity === 'sleeping' ||
                  p.work.activity === 'paused' ||
                  p.work.activity === 'offline'
                ? ['zzz']
                : ['brush', 'wrench'];
    const choices = pool.filter((t) => t !== p.tool);
    if (choices.length > 0) {
      p.tool = choices[Math.floor(r() * choices.length)] ?? p.tool;
      p.toolChangedAt = time;
    }
    p.nextToolAt = time + 2.5 + r() * 6.5;
    p.lastPaint = -1;
  }

  // The ticker moves whenever there is more than one line to read. A single line has nothing to
  // scroll and would just repeat; a long log is worth reading even if the agent has gone quiet.
  if (p.work.lines.length > 1 || p.work.busy) p.scroll += dt * 22;

  // repaint at ~20fps; the canvas upload is the expensive part, not the drawing
  if (p.lastPaint >= 0 && time - p.lastPaint < 0.05) return;
  p.lastPaint = time;
  paint(p, time);
}
