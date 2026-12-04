/**
 * Procedural textures.
 *
 * Nothing is downloaded: a miniature city only needs a few repeating patterns, and generating them
 * on a canvas keeps the page self-contained and the textures small. Every colour texture is tagged
 * sRGB; the maps are pure data.
 */
import * as THREE from 'three';

function canvas(size: number): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  if (g === null) throw new Error('2D canvas unavailable');
  return { c, g };
}

function finish(c: HTMLCanvasElement, repeatX = 1, repeatY = 1): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeatX, repeatY);
  t.anisotropy = 8;
  return t;
}

/** Small deterministic generator so the city looks the same on every load. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Window facade: colour, emissive and roughness maps drawn from one layout so lit panes sit
 * exactly on the windows.
 *
 * The pane grid is 6 columns by 8 rows. Larger panes than a naive grid plus real mullions and
 * spandrel bands is what stops a facade reading as a mosaic: at board scale the eye looks for
 * window *shapes*, not for dots.
 *
 * Lit panes are sparse by design. A real building at night is mostly dark with scattered lit
 * rooms, and a facade where every pane glows is the "mosaic" look.
 */
export function facadeTextures(seed: number): {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 512;
  const cols = 6;
  const rows = 8;
  const r = rng(seed);

  const { c: colorC, g: cg } = canvas(size);
  const { c: glowC, g: gg } = canvas(size);
  const { c: roughC, g: rg } = canvas(size);

  // wall base: a warm stone with faint panel joints
  cg.fillStyle = '#d2d6dc';
  cg.fillRect(0, 0, size, size);
  gg.fillStyle = '#000000';
  gg.fillRect(0, 0, size, size);
  rg.fillStyle = '#b0b0b0';
  rg.fillRect(0, 0, size, size);

  const cellW = size / cols;
  const cellH = size / rows;

  // vertical panel joints
  for (let col = 0; col <= cols; col += 1) {
    cg.fillStyle = 'rgba(70,78,90,0.28)';
    cg.fillRect(col * cellW - 1, 0, 2, size);
  }
  // horizontal spandrel band per floor: a darker strip under each window row
  for (let row = 0; row < rows; row += 1) {
    const y = row * cellH;
    cg.fillStyle = 'rgba(96,104,118,0.42)';
    cg.fillRect(0, y, size, cellH * 0.16);
    cg.fillStyle = 'rgba(255,255,255,0.16)';
    cg.fillRect(0, y + cellH * 0.16, size, 2);
    // slight tone shift per floor so the wall is not one flat colour
    const shade = Math.floor(r() * 14) - 7;
    cg.fillStyle = shade > 0 ? `rgba(255,255,255,${shade / 255})` : `rgba(0,0,0,${-shade / 255})`;
    cg.fillRect(0, y, size, cellH);
  }

  const padX = cellW * 0.17;
  const padTop = cellH * 0.26;
  const padBottom = cellH * 0.2;

  for (let row = 0; row < rows; row += 1) {
    // A floor shares a lighting state most of the time; a few rooms break the pattern.
    const floorLit = r() < 0.34;
    for (let col = 0; col < cols; col += 1) {
      const x = col * cellW + padX;
      const y = row * cellH + padTop;
      const w = cellW - padX * 2;
      const h = cellH - padTop - padBottom;

      // recessed reveal: a dark shadow line at the top and left of each opening
      cg.fillStyle = 'rgba(30,36,46,0.6)';
      cg.fillRect(x - 2, y - 2, w + 4, h + 4);

      // glass: a deep blue-grey that picks up the sky
      const tint = 46 + Math.floor(r() * 22);
      cg.fillStyle = `rgb(${tint},${tint + 16},${tint + 34})`;
      cg.fillRect(x, y, w, h);
      rg.fillStyle = '#242424';
      rg.fillRect(x, y, w, h);

      // mullion: one vertical bar, splitting the pane in two
      cg.fillStyle = 'rgba(26,30,38,0.85)';
      cg.fillRect(x + w / 2 - 1.5, y, 3, h);
      // sill
      cg.fillStyle = 'rgba(214,220,228,0.9)';
      cg.fillRect(x - 3, y + h, w + 6, 3);

      // Lit rooms are the exception, and they are warm rather than uniform white.
      const lit = floorLit ? r() < 0.62 : r() < 0.1;
      if (lit) {
        const warm = r() < 0.82;
        const a = 0.5 + r() * 0.5;
        gg.fillStyle = warm
          ? `rgba(255,${188 + Math.floor(r() * 34)},${104 + Math.floor(r() * 46)},${a})`
          : `rgba(${176 + Math.floor(r() * 40)},${214 + Math.floor(r() * 30)},255,${a})`;
        gg.fillRect(x, y, w, h);
        // blinds: the upper part of a lit window is often shaded
        if (r() < 0.55) {
          gg.fillStyle = 'rgba(0,0,0,0.45)';
          gg.fillRect(x, y, w, h * (0.25 + r() * 0.35));
        }
        // the mullion stays dark against the light
        gg.fillStyle = 'rgba(0,0,0,0.75)';
        gg.fillRect(x + w / 2 - 1.5, y, 3, h);
      }
    }
  }

  return {
    map: finish(colorC),
    emissiveMap: finish(glowC),
    roughnessMap: finish(roughC),
  };
}

/**
 * Board surface: paved plaza.
 *
 * The board used to be near-black asphalt, which at board scale read as a black floor under the
 * buildings. A light warm stone keeps the miniature legible in every time of day and lets the
 * shadows — which are the actual point of the lighting — show up.
 */
export function groundTexture(): THREE.CanvasTexture {
  const size = 1024;
  const { c, g } = canvas(size);
  g.fillStyle = '#b4afa4';
  g.fillRect(0, 0, size, size);

  const r = rng(77);
  // paving joints: a fine grid of slightly darker lines
  g.strokeStyle = 'rgba(60,58,52,0.16)';
  g.lineWidth = 1;
  const pavers = 48;
  for (let i = 0; i <= pavers; i += 1) {
    const p = (i / pavers) * size;
    g.beginPath();
    g.moveTo(p, 0);
    g.lineTo(p, size);
    g.moveTo(0, p);
    g.lineTo(size, p);
    g.stroke();
  }
  // per-paver tone variation, so the surface is not a single flat fill
  const step = size / pavers;
  for (let x = 0; x < pavers; x += 1) {
    for (let y = 0; y < pavers; y += 1) {
      const v = 150 + Math.floor(r() * 44);
      g.fillStyle = `rgba(${v + 6},${v + 2},${v - 8},0.34)`;
      g.fillRect(x * step + 1, y * step + 1, step - 2, step - 2);
    }
  }
  // grain
  for (let i = 0; i < 5200; i += 1) {
    const x = r() * size;
    const y = r() * size;
    const v = 120 + Math.floor(r() * 60);
    g.fillStyle = `rgba(${v},${v},${v - 6},0.22)`;
    g.fillRect(x, y, 1 + r() * 2, 1 + r() * 2);
  }
  return finish(c, 2, 2);
}

/** Soft round sprite for light beams, lens glows and stars. */
export function glowTexture(): THREE.CanvasTexture {
  const size = 256;
  const { c, g } = canvas(size);
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  grad.addColorStop(0.6, 'rgba(255,255,255,0.14)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A labelled sign painted on a canvas, used as a sprite above each district. */
export function labelTexture(text: string, sub: string, accent: string): THREE.CanvasTexture {
  const w = 768;
  const h = 240;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (g === null) throw new Error('2D canvas unavailable');

  g.clearRect(0, 0, w, h);
  const r = 30;
  g.beginPath();
  g.moveTo(r, 10);
  g.arcTo(w - 10, 10, w - 10, h - 10, r);
  g.arcTo(w - 10, h - 10, 10, h - 10, r);
  g.arcTo(10, h - 10, 10, 10, r);
  g.arcTo(10, 10, w - 10, 10, r);
  g.closePath();
  // A light plate: the console is light now, and a dark plate on a daylight scene reads as a
  // sticker rather than as signage.
  g.fillStyle = 'rgba(255,255,255,0.94)';
  g.fill();
  g.strokeStyle = accent;
  g.lineWidth = 5;
  g.stroke();

  g.fillStyle = accent;
  g.fillRect(34, 46, 9, h - 92);

  g.fillStyle = '#1b1f26';
  g.font = '700 78px "HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
  g.textBaseline = 'middle';
  g.fillText(text, 62, 92, w - 100);

  g.fillStyle = 'rgba(74,82,94,0.95)';
  g.font = '600 38px "JetBrains Mono",Consolas,monospace';
  g.fillText(sub, 62, 172, w - 100);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
