/**
 * Ground dressing: what makes the board a place rather than a set of plots on a slab.
 *
 * The board is mostly green. Roads are not a grid — they are a few long curves that swing past the
 * districts and bend around the park, with branch lanes reaching the plots. The lake is an
 * irregular shoreline with reeds, lily pads, ducks and fish, and its water is drawn by a shader
 * that actually ripples, because a flat reflective disc reads as a mirror and nothing else.
 */
import * as THREE from 'three';

import { rng } from './textures';

export interface Landscape {
  group: THREE.Group;
  /** Birds, ducks, fish and water ripples; `update` moves them. */
  update: (time: number) => void;
  /** 0..1: how much sky the water mirrors. Night turns it down, or the lake glows like a lamp. */
  setReflect: (amount: number) => void;
  /** 0..1: how bright the water body is. The shader is unlit, so the board has to dim it at night. */
  setLight: (amount: number) => void;
  /** Where the lake ended up, so the board can frame it. */
  lakeCentre: THREE.Vector2;
}

interface Bird {
  group: THREE.Group;
  wingL: THREE.Mesh;
  wingR: THREE.Mesh;
  radius: number;
  height: number;
  speed: number;
  phase: number;
  centre: THREE.Vector3;
}

interface Duck {
  group: THREE.Group;
  home: THREE.Vector2;
  radius: number;
  speed: number;
  phase: number;
}

interface Fish {
  mesh: THREE.Mesh;
  centre: THREE.Vector2;
  radius: number;
  depth: number;
  speed: number;
  phase: number;
}

interface Road {
  points: THREE.Vector2[];
  width: number;
}

/** A low-poly tree: a trunk and two stacked cones, or a round crown for the broadleaf kind. */
function treeGeometry(kind: 'conifer' | 'round'): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const trunk = new THREE.CylinderGeometry(0.9, 1.3, 9, 6);
  trunk.translate(0, 4.5, 0);
  parts.push(trunk);
  if (kind === 'conifer') {
    const a = new THREE.ConeGeometry(7, 13, 8);
    a.translate(0, 14, 0);
    parts.push(a);
    const b = new THREE.ConeGeometry(5.2, 11, 8);
    b.translate(0, 22, 0);
    parts.push(b);
  } else {
    const a = new THREE.IcosahedronGeometry(8, 1);
    a.translate(0, 15, 0);
    parts.push(a);
    const b = new THREE.IcosahedronGeometry(5.5, 1);
    b.translate(3, 20, 2);
    parts.push(b);
  }
  return mergeGeometries(parts);
}

/** Minimal geometry merge: positions and normals only, non-indexed. */
function mergeGeometries(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  for (const g of list) {
    const nonIndexed = g.index === null ? g : g.toNonIndexed();
    const p = nonIndexed.getAttribute('position');
    const n = nonIndexed.getAttribute('normal');
    for (let i = 0; i < p.count; i += 1) {
      positions.push(p.getX(i), p.getY(i), p.getZ(i));
      if (n !== undefined) normals.push(n.getX(i), n.getY(i), n.getZ(i));
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return out;
}

/** Sample a smooth curve through control points, so a road is a spline and not a polyline. */
function sampleCurve(ctrl: [number, number][], steps: number): THREE.Vector2[] {
  const curve = new THREE.CatmullRomCurve3(
    ctrl.map(([x, z]) => new THREE.Vector3(x, 0, z)),
    false,
    'catmullrom',
    0.5,
  );
  const out: THREE.Vector2[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const p = curve.getPoint(i / steps);
    out.push(new THREE.Vector2(p.x, p.z));
  }
  return out;
}

/**
 * Turn a centre line into a flat ribbon of the given width. The ribbon is built by offsetting each
 * sample along its normal, so a curving road keeps its width instead of pinching at the bends.
 */
function ribbonGeometry(points: THREE.Vector2[], width: number, y: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    const p = points[i]!;
    const a = points[Math.max(0, i - 1)]!;
    const b = points[Math.min(n - 1, i + 1)]!;
    const dir = new THREE.Vector2().subVectors(b, a).normalize();
    const nx = -dir.y;
    const nz = dir.x;
    pos.push(p.x + nx * width * 0.5, y, p.y + nz * width * 0.5);
    pos.push(p.x - nx * width * 0.5, y, p.y - nz * width * 0.5);
    if (i < n - 1) {
      const k = i * 2;
      // Wound so the face points up (+Y); the other order is back-facing and disappears.
      idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** Signed distance to a road ribbon, used to keep trees and props off the tarmac. */
function distToRoad(roads: Road[], x: number, z: number): number {
  let best = Infinity;
  for (const road of roads) {
    for (let i = 0; i < road.points.length - 1; i += 1) {
      const a = road.points[i]!;
      const b = road.points[i + 1]!;
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const len2 = abx * abx + aby * aby;
      const t =
        len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.y) * aby) / len2));
      const d = Math.hypot(x - (a.x + abx * t), z - (a.y + aby * t)) - road.width / 2;
      if (d < best) best = d;
    }
  }
  return best;
}

/** The lake's shoreline: a closed blob, not a circle. Same function is used for the rim, the
 *  water, and to keep trees and paths out of it, so everything agrees on where the shore is. */
function shoreRadius(angle: number, base: number): number {
  return (
    base *
    (1 +
      0.2 * Math.sin(angle * 2 + 0.6) +
      0.11 * Math.sin(angle * 3 + 1.9) +
      0.07 * Math.sin(angle * 5 + 4.1) +
      0.04 * Math.sin(angle * 9 + 0.3))
  );
}

function shoreGeometry(base: number, y: number, scale = 1, segments = 72): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  for (let i = 0; i <= segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const rad = shoreRadius(a, base) * scale;
    const x = Math.cos(a) * rad;
    const z = Math.sin(a) * rad;
    // The shape is drawn in XY and laid flat by rotating -90° about X, which maps y to -z. Draw
    // it with -z so the shoreline lands where insideShore() says it does.
    if (i === 0) shape.moveTo(x, -z);
    else shape.lineTo(x, -z);
  }
  const geo = new THREE.ShapeGeometry(shape);
  // ShapeGeometry lies in the XY plane facing +Z. Rotating by -90° about X lays it flat and keeps
  // the face pointing up; +90° would turn it face-down and it would be culled.
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, y, 0);
  return geo;
}

function insideShore(
  x: number,
  z: number,
  cx: number,
  cz: number,
  base: number,
  margin = 0,
): boolean {
  const dx = x - cx;
  const dz = z - cz;
  const a = Math.atan2(dz, dx);
  return Math.hypot(dx, dz) < shoreRadius(a, base) + margin;
}

/**
 * Pick the lake's position from where the districts actually are.
 *
 * A hard-coded position breaks the moment the layout changes — the lake ends up under a building.
 * This samples a grid of candidate spots, keeps the ones that are clear of every plot by a margin,
 * and takes the one furthest from the nearest district, so the lake always sits in the emptiest
 * part of the board.
 */
function findLakeSite(
  board: number,
  plots: { x: number; z: number }[],
  plotSize: number,
  radius: number,
): THREE.Vector2 {
  const half = board / 2;
  const step = board / 26;
  let best = new THREE.Vector2(0, 0);
  let bestScore = -Infinity;
  for (let gx = -10; gx <= 10; gx += 1) {
    for (let gz = -10; gz <= 10; gz += 1) {
      const x = gx * step;
      const z = gz * step;
      // keep the whole lake, plus a shore, inside the board
      if (Math.abs(x) > half - radius * 1.5 || Math.abs(z) > half - radius * 1.5) continue;
      let nearest = Infinity;
      for (const p of plots) nearest = Math.min(nearest, Math.hypot(p.x - x, p.z - z));
      if (nearest < radius * 1.35 + plotSize * 0.5) continue;
      // prefer open space, and mildly prefer the middle of the board so the lake is not an
      // afterthought in a corner
      const score = nearest - Math.hypot(x, z) * 0.12;
      if (score > bestScore) {
        bestScore = score;
        best = new THREE.Vector2(x, z);
      }
    }
  }
  return best;
}

export function buildLandscape(
  board: number,
  plot: number,
  grid: number,
  plots: { x: number; z: number }[] = [],
): Landscape {
  const group = new THREE.Group();
  const r = rng(2026);
  const half = board / 2;

  /* ---- the whole board is a lawn; paving only where there is a road or a plot ---- */
  const turf = new THREE.Mesh(
    new THREE.PlaneGeometry(board + 300, board + 300, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x5c8f47, roughness: 0.96, metalness: 0 }),
  );
  turf.rotation.x = -Math.PI / 2;
  turf.position.y = 0.2;
  turf.receiveShadow = true;
  group.add(turf);

  // Two darker mowing bands, so the green is not one flat fill.
  const bandMat = new THREE.MeshStandardMaterial({
    color: 0x4f7f3e,
    roughness: 0.96,
    metalness: 0,
  });
  for (let i = 0; i < 9; i += 1) {
    const band = new THREE.Mesh(new THREE.PlaneGeometry(board + 300, 150), bandMat);
    band.rotation.x = -Math.PI / 2;
    band.position.set(0, 0.3, -half - 150 + (i + 0.5) * ((board + 300) / 9));
    band.receiveShadow = true;
    group.add(band);
  }

  /* ---- roads: a few long curves, no grid ---- */
  const roads: Road[] = [];
  const addRoad = (ctrl: [number, number][], width: number): void => {
    roads.push({ points: sampleCurve(ctrl, 90), width });
  };
  // a ring road that swings round the whole board
  addRoad(
    [
      [-half + 90, -half + 120],
      [-half * 0.35, -half + 60],
      [half * 0.4, -half + 150],
      [half - 70, -half * 0.3],
      [half - 120, half * 0.35],
      [half * 0.3, half - 90],
      [-half * 0.45, half - 140],
      [-half + 110, half * 0.3],
      [-half + 60, -half * 0.4],
      [-half + 90, -half + 120],
    ],
    34,
  );
  // an avenue that cuts across on a diagonal and bends round the park
  addRoad(
    [
      [-half + 60, -half * 0.72],
      [-half * 0.55, -half * 0.5],
      [-half * 0.2, -half * 0.34],
      [half * 0.12, -half * 0.3],
      [half * 0.52, -half * 0.1],
      [half * 0.62, half * 0.36],
      [half * 0.4, half * 0.7],
    ],
    30,
  );
  // a second avenue, the other way
  addRoad(
    [
      [half - 70, -half * 0.66],
      [half * 0.5, -half * 0.42],
      [half * 0.16, -half * 0.06],
      [-half * 0.3, half * 0.14],
      [-half * 0.6, half * 0.46],
      [-half * 0.5, half * 0.8],
    ],
    26,
  );
  // a short spur up to the middle of the board
  addRoad(
    [
      [-half * 0.02, half - 80],
      [-half * 0.06, half * 0.5],
      [half * 0.05, half * 0.24],
    ],
    22,
  );

  const roadMat = new THREE.MeshStandardMaterial({
    color: 0x4a4f57,
    roughness: 0.93,
    metalness: 0.04,
  });
  const kerbMat = new THREE.MeshStandardMaterial({ color: 0xc9c3b6, roughness: 0.85 });
  const markMat = new THREE.MeshBasicMaterial({
    color: 0xf2f4f7,
    transparent: true,
    opacity: 0.55,
  });
  for (const road of roads) {
    const kerb = new THREE.Mesh(ribbonGeometry(road.points, road.width + 6, 0.5), kerbMat);
    kerb.receiveShadow = true;
    group.add(kerb);
    const surface = new THREE.Mesh(ribbonGeometry(road.points, road.width, 0.7), roadMat);
    surface.receiveShadow = true;
    group.add(surface);
    const line = new THREE.Mesh(ribbonGeometry(road.points, 1.4, 0.9), markMat);
    group.add(line);
  }

  /* ---- the lake: an irregular shore, rippling water, reeds, lilies, ducks and fish ---- */
  const lakeBase = board * 0.075;
  const LAKE_Y = 1.4;
  // Placed from the real district positions, not a fixed corner: the layout can be rearranged by
  // the user at any time, and a lake under a building is worse than no lake.
  const lakeC = findLakeSite(board, plots, plot, lakeBase);

  // a shingle beach around the water, drawn slightly wider than the water itself
  const beach = new THREE.Mesh(
    shoreGeometry(lakeBase, 0.9, 1.14),
    new THREE.MeshStandardMaterial({ color: 0xd2c9b2, roughness: 0.9 }),
  );
  beach.position.set(lakeC.x, 0, lakeC.y);
  beach.receiveShadow = true;
  group.add(beach);

  // the lake bed, visible through the water
  const bed = new THREE.Mesh(
    shoreGeometry(lakeBase, 0.6, 0.98),
    new THREE.MeshStandardMaterial({ color: 0x1f4a4f, roughness: 0.95 }),
  );
  bed.position.set(lakeC.x, 0, lakeC.y);
  group.add(bed);

  const waterMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      time: { value: 0 },
      deep: { value: new THREE.Color('#14506e') },
      shallow: { value: new THREE.Color('#3d8fa0') },
      sky: { value: new THREE.Color('#9fc4dc') },
      glint: { value: new THREE.Color('#ffffff') },
      sunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
      /** How much of the sky reflection is allowed through; the board turns it down at night. */
      reflect: { value: 0.5 },
      /**
       * Overall brightness of the water body. The shader is unlit, so without this the lake keeps
       * daytime colours at night and glows like a lightbox.
       */
      light: { value: 1 },
    },
    vertexShader: `
      varying vec2 vPos;
      void main() {
        // World position, not local: the ripple pattern and the shore gradient are both in world
        // space, so they must not slide when the lake is moved across the board.
        vec4 world = modelMatrix * vec4(position, 1.0);
        vPos = world.xz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: `
      uniform float time;
      uniform vec3 deep;
      uniform vec3 shallow;
      uniform vec3 sky;
      uniform vec3 glint;
      uniform vec3 sunDir;
      uniform float reflect;
      uniform float light;
      varying vec2 vPos;

      // Two octaves of moving sine ridges. Cheap, but it reads as water in motion rather than as a
      // mirror: the highlights slide, and the shore gets a lighter band.
      float wave(vec2 p, float t) {
        float h = 0.0;
        h += sin(p.x * 0.09 + t * 1.1) * 0.5;
        h += sin(p.y * 0.13 - t * 0.8) * 0.5;
        h += sin((p.x + p.y) * 0.06 + t * 0.6) * 0.6;
        h += sin((p.x - p.y) * 0.17 - t * 1.4) * 0.3;
        return h;
      }

      void main() {
        vec2 p = vPos;
        float e = 1.5;
        float h0 = wave(p, time);
        float hx = wave(p + vec2(e, 0.0), time);
        float hz = wave(p + vec2(0.0, e), time);
        // A stronger slope than a real lake, because at board scale the ripple has to be readable
        // from a kilometre away or it just looks like a flat blue disc.
        vec3 n = normalize(vec3((h0 - hx) * 2.2, 1.0, (h0 - hz) * 2.2));

        // Fresnel: looking straight down you see into the water, at a grazing angle it mirrors the sky.
        vec3 view = normalize(cameraPosition - vec3(p.x, 0.0, p.y));
        float fres = pow(1.0 - clamp(dot(view, n), 0.0, 1.0), 3.0);

        // shallower near the shore
        float r = length(p - vec2(${lakeC.x.toFixed(1)}, ${lakeC.y.toFixed(1)}));
        float edge = smoothstep(${(lakeBase * 0.55).toFixed(1)}, ${(lakeBase * 1.25).toFixed(1)}, r);
        // the crest of each ripple is lighter, the trough darker: this is what makes it read as
        // moving water rather than as a tinted pane of glass
        float crest = smoothstep(-0.6, 1.1, h0);
        vec3 body = mix(deep, shallow, clamp(edge * 0.6 + crest * 0.55, 0.0, 1.0));

        vec3 c = mix(body, sky, clamp(fres, 0.0, reflect));

        // sun glints: sharp sparkles where the ripple normal lines up with the light
        vec3 mid = normalize(sunDir + view);
        float spec = pow(max(dot(n, mid), 0.0), 60.0);
        c += glint * spec * 1.6 * step(0.01, reflect);

        gl_FragColor = vec4(c * light, mix(0.88, 0.96, fres));
      }`,
  });
  const water = new THREE.Mesh(shoreGeometry(lakeBase, LAKE_Y, 1), waterMat);
  water.position.set(lakeC.x, 0, lakeC.y);
  water.renderOrder = 2;
  group.add(water);

  // reeds round the shore, in clumps
  const reedMat = new THREE.MeshStandardMaterial({ color: 0x6f8f3a, roughness: 0.9 });
  const reedGeo = new THREE.ConeGeometry(1.1, 14, 5);
  reedGeo.translate(0, 7, 0);
  const reeds: { x: number; z: number; s: number; a: number }[] = [];
  for (let i = 0; i < 20; i += 1) {
    const a0 = r() * Math.PI * 2;
    for (let j = 0; j < 9; j += 1) {
      const a = a0 + (r() - 0.5) * 0.32;
      const rad = shoreRadius(a, lakeBase) * (0.94 + r() * 0.12);
      reeds.push({
        x: lakeC.x + Math.cos(a) * rad,
        z: lakeC.y + Math.sin(a) * rad,
        s: 0.7 + r() * 0.7,
        a: r() * Math.PI * 2,
      });
    }
  }
  const reedMesh = new THREE.InstancedMesh(reedGeo, reedMat, reeds.length);
  {
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    reeds.forEach((rd, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rd.a);
      m.compose(new THREE.Vector3(rd.x, 0.6, rd.z), q, new THREE.Vector3(rd.s, rd.s, rd.s));
      reedMesh.setMatrixAt(i, m);
    });
  }
  group.add(reedMesh);

  // lily pads: flat discs with a notch, scattered across the water
  const padMat = new THREE.MeshStandardMaterial({ color: 0x4c8a3f, roughness: 0.7 });
  const padGeo = new THREE.CircleGeometry(5, 14, 0, Math.PI * 1.75);
  padGeo.rotateX(-Math.PI / 2);
  const pads: { x: number; z: number; s: number; a: number }[] = [];
  for (let i = 0; i < 26; i += 1) {
    const a = r() * Math.PI * 2;
    const rad = shoreRadius(a, lakeBase) * (0.2 + r() * 0.62);
    pads.push({
      x: lakeC.x + Math.cos(a) * rad,
      z: lakeC.y + Math.sin(a) * rad,
      s: 0.7 + r() * 0.8,
      a: r() * Math.PI * 2,
    });
  }
  const padMesh = new THREE.InstancedMesh(padGeo, padMat, pads.length);
  {
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    pads.forEach((p, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.a);
      m.compose(new THREE.Vector3(p.x, LAKE_Y + 0.25, p.z), q, new THREE.Vector3(p.s, 1, p.s));
      padMesh.setMatrixAt(i, m);
    });
  }
  group.add(padMesh);
  // a few pink blooms on the pads
  const bloomMat = new THREE.MeshStandardMaterial({ color: 0xf0a6c0, roughness: 0.6 });
  const bloomGeo = new THREE.ConeGeometry(2.2, 2.6, 7);
  bloomGeo.rotateX(Math.PI);
  bloomGeo.translate(0, 1.3, 0);
  const blooms = new THREE.InstancedMesh(bloomGeo, bloomMat, 9);
  {
    const m = new THREE.Matrix4();
    for (let i = 0; i < 9; i += 1) {
      const p = pads[i]!;
      m.makeTranslation(p.x, LAKE_Y + 0.4, p.z);
      blooms.setMatrixAt(i, m);
    }
  }
  group.add(blooms);

  // ducks: a body, a head and a beak, paddling in slow loops on the surface
  const duckBodyMat = new THREE.MeshStandardMaterial({ color: 0xf4f1e8, roughness: 0.7 });
  const duckHeadMat = new THREE.MeshStandardMaterial({ color: 0x2f6b46, roughness: 0.6 });
  const beakMat = new THREE.MeshStandardMaterial({ color: 0xe8a23a, roughness: 0.6 });
  const ducks: Duck[] = [];
  for (let i = 0; i < 7; i += 1) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.SphereGeometry(3.2, 12, 10), duckBodyMat);
    body.scale.set(1, 0.72, 1.5);
    body.position.y = 1.4;
    body.castShadow = true;
    g.add(body);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(1, 1.2, 3, 8), duckBodyMat);
    neck.position.set(0, 3.6, 3.2);
    g.add(neck);
    const head = new THREE.Mesh(new THREE.SphereGeometry(1.7, 10, 10), duckHeadMat);
    head.position.set(0, 5.4, 3.6);
    g.add(head);
    const beak = new THREE.Mesh(new THREE.ConeGeometry(0.9, 2.2, 6), beakMat);
    beak.rotation.x = Math.PI / 2;
    beak.position.set(0, 5.2, 5.6);
    g.add(beak);
    group.add(g);
    const a = r() * Math.PI * 2;
    const rad = lakeBase * (0.15 + r() * 0.45);
    ducks.push({
      group: g,
      home: new THREE.Vector2(lakeC.x + Math.cos(a) * rad, lakeC.y + Math.sin(a) * rad),
      radius: 16 + r() * 26,
      speed: (r() < 0.5 ? 1 : -1) * (0.14 + r() * 0.1),
      phase: r() * Math.PI * 2,
    });
  }

  // fish: dark shapes just under the surface, visible through the water
  const fishMat = new THREE.MeshBasicMaterial({
    color: 0xc4622e,
    transparent: true,
    opacity: 0.75,
  });
  const fishGeo = new THREE.ConeGeometry(1.5, 7, 6);
  fishGeo.rotateX(Math.PI / 2);
  const fish: Fish[] = [];
  for (let i = 0; i < 12; i += 1) {
    const mesh = new THREE.Mesh(
      fishGeo,
      i % 3 === 0
        ? new THREE.MeshBasicMaterial({ color: 0xe8c24a, transparent: true, opacity: 0.75 })
        : fishMat,
    );
    mesh.scale.set(1, 0.4, 1);
    group.add(mesh);
    const a = r() * Math.PI * 2;
    fish.push({
      mesh,
      centre: new THREE.Vector2(
        lakeC.x + Math.cos(a) * lakeBase * 0.25,
        lakeC.y + Math.sin(a) * lakeBase * 0.25,
      ),
      radius: lakeBase * (0.15 + r() * 0.5),
      depth: LAKE_Y - 0.8 - r() * 0.6,
      speed: (r() < 0.5 ? 1 : -1) * (0.3 + r() * 0.3),
      phase: r() * Math.PI * 2,
    });
  }

  /* ---- gravel paths that wander through the green ---- */
  // All three lead to the lake, wherever it is, so the water is always reachable on foot.
  const pathMat = new THREE.MeshStandardMaterial({ color: 0xcfc3a4, roughness: 0.93 });
  const paths: [number, number][][] = [
    [
      [half * 0.1, half * 0.78],
      [half * -0.12, half * 0.66],
      [lakeC.x + lakeBase * 1.5, lakeC.y + lakeBase * 0.4],
    ],
    [
      [-half * 0.84, -half * 0.1],
      [-half * 0.72, half * 0.2],
      [lakeC.x - lakeBase * 0.5, lakeC.y - lakeBase * 1.4],
    ],
    [
      [-half * 0.1, half * 0.1],
      [-half * 0.28, half * 0.3],
      [lakeC.x + lakeBase * 1.2, lakeC.y - lakeBase * 0.9],
    ],
  ];
  const pathLines: THREE.Vector2[][] = [];
  for (const ctrl of paths) {
    const pts = sampleCurve(ctrl, 40);
    pathLines.push(pts);
    const p = new THREE.Mesh(ribbonGeometry(pts, 14, 0.6), pathMat);
    p.receiveShadow = true;
    group.add(p);
  }

  /* ---- trees: everywhere there is green, and not on a road ---- */
  const conifer = treeGeometry('conifer');
  const round = treeGeometry('round');
  const leafA = new THREE.MeshStandardMaterial({ color: 0x3f7d3a, roughness: 0.9 });
  const leafB = new THREE.MeshStandardMaterial({ color: 0x6a9c45, roughness: 0.9 });
  const leafC = new THREE.MeshStandardMaterial({ color: 0x8fae52, roughness: 0.9 });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a32, roughness: 0.9 });

  const spots: { x: number; z: number; kind: 0 | 1 | 2; scale: number }[] = [];
  const cell = board / grid;
  const nearPlot = (x: number, z: number): boolean => {
    // Keep trees off the plots. A district's own plot is drawn by the board, not here. The real
    // positions are used when they are known, because the user can drag a district anywhere; the
    // grid is only the fallback for a board with no districts yet.
    if (plots.length > 0) {
      for (const p of plots) {
        if (Math.abs(x - p.x) < plot * 0.72 && Math.abs(z - p.z) < plot * 0.72) return true;
      }
      return false;
    }
    const cx = Math.round(x / cell) * cell;
    const cz = Math.round(z / cell) * cell;
    return Math.abs(x - cx) < plot * 0.62 && Math.abs(z - cz) < plot * 0.62;
  };
  // a dense scatter over the whole board; the count scales with the area so the density holds
  const count = Math.round(2600 * (board / 3600) ** 2);
  for (let i = 0; i < count; i += 1) {
    const x = (r() - 0.5) * (board + 220);
    const z = (r() - 0.5) * (board + 220);
    if (nearPlot(x, z)) continue;
    if (distToRoad(roads, x, z) < 14) continue;
    if (insideShore(x, z, lakeC.x, lakeC.y, lakeBase, 22)) continue;
    let onPath = false;
    for (const line of pathLines) {
      for (let j = 0; j < line.length - 1; j += 1) {
        const a = line[j]!;
        const b = line[j + 1]!;
        if (Math.hypot(x - (a.x + b.x) / 2, z - (a.y + b.y) / 2) < 14) {
          onPath = true;
          break;
        }
      }
      if (onPath) break;
    }
    if (onPath) continue;
    const kind = r() < 0.38 ? 0 : r() < 0.5 ? 1 : 2;
    spots.push({ x, z, kind, scale: 0.65 + r() * 0.9 });
  }

  const trunkGeo = new THREE.CylinderGeometry(0.9, 1.3, 9, 6);
  trunkGeo.translate(0, 4.5, 0);
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, spots.length);
  {
    const m = new THREE.Matrix4();
    spots.forEach((s, i) => {
      m.makeScale(s.scale, s.scale, s.scale);
      m.setPosition(s.x, 0.4, s.z);
      trunks.setMatrixAt(i, m);
    });
  }
  trunks.castShadow = true;
  group.add(trunks);

  for (const [kind, geo, mat] of [
    [0, conifer, leafA],
    [1, round, leafB],
    [2, round, leafC],
  ] as const) {
    const list = spots.filter((s) => s.kind === kind);
    if (list.length === 0) continue;
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    list.forEach((s, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), r() * Math.PI * 2);
      m.compose(new THREE.Vector3(s.x, 0.4, s.z), q, new THREE.Vector3(s.scale, s.scale, s.scale));
      mesh.setMatrixAt(i, m);
    });
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  /* ---- street lamps along the roads ---- */
  const lampPositions: { x: number; z: number; a: number }[] = [];
  for (const road of roads) {
    const step = Math.max(4, Math.floor(road.points.length / 22));
    for (let i = 2; i < road.points.length - 2; i += step) {
      const p = road.points[i]!;
      const a = road.points[i + 1]!;
      const dir = new THREE.Vector2().subVectors(a, p).normalize();
      lampPositions.push({
        x: p.x - dir.y * (road.width / 2 + 7),
        z: p.y + dir.x * (road.width / 2 + 7),
        a: Math.atan2(-dir.y, dir.x),
      });
    }
  }
  const poleGeo = mergeGeometries([
    (() => {
      const g = new THREE.CylinderGeometry(0.8, 1, 24, 6);
      g.translate(0, 12, 0);
      return g;
    })(),
    (() => {
      const g = new THREE.BoxGeometry(7, 0.7, 0.7);
      g.translate(2.8, 24, 0);
      return g;
    })(),
  ]);
  const poles = new THREE.InstancedMesh(
    poleGeo,
    new THREE.MeshStandardMaterial({ color: 0x4a525e, roughness: 0.5, metalness: 0.7 }),
    lampPositions.length,
  );
  const bulbGeo = new THREE.SphereGeometry(2.2, 8, 8);
  bulbGeo.translate(6, 23.4, 0);
  const bulbs = new THREE.InstancedMesh(
    bulbGeo,
    new THREE.MeshBasicMaterial({ color: 0xffe2a8 }),
    lampPositions.length,
  );
  {
    const m = new THREE.Matrix4();
    lampPositions.forEach((p, i) => {
      m.makeRotationY(p.a);
      m.setPosition(p.x, 0, p.z);
      poles.setMatrixAt(i, m);
      bulbs.setMatrixAt(i, m);
    });
  }
  poles.castShadow = true;
  group.add(poles);
  group.add(bulbs);

  /* ---- benches beside the paths, and a pavilion by the water ---- */
  const benchGeo = new THREE.BoxGeometry(9, 1.2, 3);
  const benchMat = new THREE.MeshStandardMaterial({ color: 0x8a6a4a, roughness: 0.8 });
  const benchSpots: { x: number; z: number; a: number }[] = [];
  for (const line of pathLines) {
    for (let i = 4; i < line.length - 4; i += 9) {
      const p = line[i]!;
      const q = line[i + 1]!;
      const dir = new THREE.Vector2().subVectors(q, p).normalize();
      benchSpots.push({ x: p.x - dir.y * 11, z: p.y + dir.x * 11, a: Math.atan2(dir.x, dir.y) });
    }
  }
  const benches = new THREE.InstancedMesh(benchGeo, benchMat, benchSpots.length);
  {
    const m = new THREE.Matrix4();
    benchSpots.forEach((b, i) => {
      m.makeRotationY(b.a);
      m.setPosition(b.x, 2.4, b.z);
      benches.setMatrixAt(i, m);
    });
  }
  benches.castShadow = true;
  group.add(benches);

  // a pavilion on the lake shore
  const stand = new THREE.Group();
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(13, 14, 2.4, 24),
    new THREE.MeshStandardMaterial({ color: 0xd8d2c6, roughness: 0.7 }),
  );
  base.position.y = 2.6;
  stand.add(base);
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * Math.PI * 2;
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.7, 0.7, 13, 8),
      new THREE.MeshStandardMaterial({ color: 0xf2efe8, roughness: 0.6 }),
    );
    post.position.set(Math.cos(a) * 11, 10, Math.sin(a) * 11);
    post.castShadow = true;
    stand.add(post);
  }
  const roofCone = new THREE.Mesh(
    new THREE.ConeGeometry(15, 8, 24),
    new THREE.MeshStandardMaterial({ color: 0x7c4a3a, roughness: 0.8 }),
  );
  roofCone.position.y = 20.5;
  roofCone.castShadow = true;
  stand.add(roofCone);
  stand.position.set(lakeC.x - lakeBase * 1.35, 0, lakeC.y + lakeBase * 0.5);
  group.add(stand);

  /* ---- birds ---- */
  const birds: Bird[] = [];
  const birdMat = new THREE.MeshBasicMaterial({ color: 0x1c2129, side: THREE.DoubleSide });
  const wingGeo = new THREE.BufferGeometry();
  wingGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 9, 0, 0, 4.5, 0, 5], 3),
  );
  for (let i = 0; i < 16; i += 1) {
    const g = new THREE.Group();
    const wl = new THREE.Mesh(wingGeo, birdMat);
    const wr = new THREE.Mesh(wingGeo, birdMat);
    wr.scale.x = -1;
    g.add(wl, wr);
    const body = new THREE.Mesh(new THREE.ConeGeometry(1.2, 6, 5), birdMat);
    body.rotation.x = Math.PI / 2;
    g.add(body);
    group.add(g);
    birds.push({
      group: g,
      wingL: wl,
      wingR: wr,
      radius: board * (0.16 + r() * 0.4),
      height: 220 + r() * 340,
      speed: (r() < 0.5 ? 1 : -1) * (0.09 + r() * 0.13),
      phase: r() * Math.PI * 2,
      centre: new THREE.Vector3((r() - 0.5) * board * 0.5, 0, (r() - 0.5) * board * 0.5),
    });
  }

  const update = (time: number): void => {
    (waterMat.uniforms.time as { value: number }).value = time;

    for (const b of birds) {
      const a = time * b.speed + b.phase;
      b.group.position.set(
        b.centre.x + Math.cos(a) * b.radius,
        b.height + Math.sin(a * 3) * 14,
        b.centre.z + Math.sin(a) * b.radius,
      );
      b.group.rotation.y = -a + (b.speed < 0 ? Math.PI : 0);
      const flap = Math.sin(time * 9 + b.phase) * 0.7;
      b.wingL.rotation.z = flap;
      b.wingR.rotation.z = -flap;
    }

    for (const d of ducks) {
      const a = time * d.speed + d.phase;
      const x = d.home.x + Math.cos(a) * d.radius;
      const z = d.home.y + Math.sin(a) * d.radius;
      d.group.position.set(x, LAKE_Y + Math.sin(time * 2 + d.phase) * 0.25, z);
      // face along the direction of travel
      d.group.rotation.y =
        Math.atan2(-Math.sin(a) * d.speed, Math.cos(a) * d.speed) - Math.PI / 2 + Math.PI;
      d.group.rotation.z = Math.sin(time * 1.3 + d.phase) * 0.06;
    }

    for (const f of fish) {
      const a = time * f.speed + f.phase;
      const x = f.centre.x + Math.cos(a) * f.radius;
      const z = f.centre.y + Math.sin(a) * f.radius;
      f.mesh.position.set(x, f.depth, z);
      f.mesh.rotation.y =
        Math.atan2(-Math.sin(a) * f.speed, Math.cos(a) * f.speed) - Math.PI / 2 + Math.PI;
    }
  };
  update(0);

  return {
    group,
    update,
    lakeCentre: lakeC,
    setReflect: (amount: number) => {
      (waterMat.uniforms.reflect as { value: number }).value = amount;
    },
    setLight: (amount: number) => {
      (waterMat.uniforms.light as { value: number }).value = amount;
    },
  };
}
