/**
 * The miniature board.
 *
 * One class owns the renderer, the scene and the frame loop. It exposes what the console needs —
 * district and agent data in, a pick callback, setters for time of day and camera view, and
 * layout drag — and hides everything else, so the Vue layer never touches three.js types.
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { TIMES, VIEWS, type TimeKey, type ViewKey } from './presets';
import { buildDistrict, buildShared, kitForSlug, type KitShared } from './buildings';
import { buildLandscape, type Landscape } from './landscape';
import {
  animateAgent,
  buildAgent,
  paintBubble,
  walkTo,
  type AgentState,
  type AgentVisual,
} from './agents';
import {
  animateWorkPanel,
  buildWorkPanel,
  updateWorkPanel,
  type RegionWork,
  type WorkPanel,
} from './workpanel';
import { glowTexture, groundTexture, labelTexture, rng } from './textures';

export interface DistrictInput {
  id: string;
  slug: string;
  name: string;
  kind: string;
  state: string;
  health: string;
  runningTasks: number;
  pendingApprovals: number;
  workers: number;
  /** 0..1 normalised layout coordinates from the saved world layout. */
  nx: number;
  ny: number;
}

export interface LayoutPoint {
  region_id: string;
  x: number;
  y: number;
}

export interface ScreenPoint {
  id: string;
  x: number;
  y: number;
  visible: boolean;
}

/**
 * Board edge in world units.
 *
 * Bigger than the seventeen regions need, on purpose: the layout is normalised 0..1, so the
 * regions spread out over whatever size the board is. Growing it later means re-tuning the camera
 * distances, the shadow frustum and the tree density, so it is sized now for a few dozen more
 * regions rather than for the current count.
 */
export const BOARD = 5200;
export const PLOT = 400;
/** Cells per side for the landscape's tree-exclusion grid; matches the board's aspect. */
const GRID = 7;
/** Closest and farthest the camera can get. Both scale with the board. */
const ZOOM_MIN = 380;
const ZOOM_MAX = BOARD * 1.6;

function toneColor(health: string): string {
  if (health === 'healthy') return '#52d6c0';
  if (health === 'degraded') return '#f0b454';
  return '#f2718b';
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * A district's plot outline: a rounded squircle with a wobble, so no two plots are the same shape
 * and none of them is a square.
 */
function plotShape(half: number, seed: number): THREE.Shape {
  const r = rng(seed);
  const wob = [0.86 + r() * 0.26, 0.86 + r() * 0.26, 0.86 + r() * 0.26, 0.86 + r() * 0.26];
  const corners: [number, number][] = [
    [half, half],
    [-half, half],
    [-half, -half],
    [half, -half],
  ];
  const pts: THREE.Vector2[] = [];
  const per = 10;
  for (let c = 0; c < 4; c += 1) {
    const [cx, cy] = corners[c]!;
    const [nx, ny] = corners[(c + 1) % 4]!;
    for (let i = 0; i < per; i += 1) {
      const t = i / per;
      // superellipse-ish: push the point out towards the corner so the sides bulge
      const x = cx + (nx - cx) * t;
      const y = cy + (ny - cy) * t;
      const bulge = 1 + (wob[c]! - 0.86) * Math.sin(t * Math.PI) * 0.5;
      pts.push(new THREE.Vector2(x * bulge, y * bulge));
    }
  }
  const shape = new THREE.Shape();
  // Catmull-Rom through the points, so the corners round off instead of staying sharp.
  const closed = new THREE.CatmullRomCurve3(
    pts.map((p) => new THREE.Vector3(p.x, p.y, 0)),
    true,
  );
  const sampled = closed.getPoints(120);
  shape.moveTo(sampled[0]!.x, sampled[0]!.y);
  for (let i = 1; i < sampled.length; i += 1) shape.lineTo(sampled[i]!.x, sampled[i]!.y);
  shape.closePath();
  return shape;
}

/**
 * The plot as a slab, with UVs in world units so the paving texture tiles at a sensible size
 * instead of being stretched across the whole outline. ExtrudeGeometry's default UVs are the raw
 * shape coordinates, which is why the paving came out as one giant smeared tile.
 */
function plotGeometry(half: number, seed: number, depth: number): THREE.BufferGeometry {
  const geo = new THREE.ExtrudeGeometry(plotShape(half, seed), { depth, bevelEnabled: false });
  const uv = geo.getAttribute('uv');
  if (uv !== undefined) {
    for (let i = 0; i < uv.count; i += 1) {
      uv.setXY(i, uv.getX(i) / 220, uv.getY(i) / 220);
    }
    uv.needsUpdate = true;
  }
  return geo;
}

export class Board {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  /** Name plates only; rendered after the composer so bloom cannot wash the text out. */
  private plateScene = new THREE.Scene();
  private plates: THREE.Sprite[] = [];
  /** Rooftop work panels, keyed by region id. */
  private workPanels = new Map<string, WorkPanel>();
  /** Whether the rooftop work panels are drawn. */
  showWork = true;
  /** Name plates can be switched off, which is how the sun disc gets photographed without a label
   *  sitting on top of it. */
  showPlates = true;
  /** Thought bubbles, drawn with the plates so bloom cannot wash their text out. */
  private bubbles = new Map<string, THREE.Sprite>();
  private camera: THREE.PerspectiveCamera;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private sun = new THREE.DirectionalLight(0xffffff, 1);
  private hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
  private skyMat: THREE.ShaderMaterial;
  private sky: THREE.Mesh;
  private stars: THREE.Points;
  private starMat: THREE.PointsMaterial;
  private glowTex: THREE.CanvasTexture;
  private sunDisc: THREE.Sprite;
  private sunHalo: THREE.Sprite;

  private shared: KitShared;
  private landscape: Landscape;
  /** Positions the landscape was built for, so it is only rebuilt when the layout really moves. */
  private landscapeKey = '';
  /** Set when the districts changed; the views are reframed at the end of `setDistricts`. */
  private reframe = false;
  private districts = new Map<
    string,
    {
      root: THREE.Group;
      beacon: THREE.Mesh;
      beam: THREE.Mesh;
      frame: THREE.Mesh;
      mats: THREE.MeshStandardMaterial[];
      height: number;
    }
  >();
  private agents = new Map<string, { visual: AgentVisual; state: AgentState }>();
  private pickables: THREE.Object3D[] = [];
  private rays: THREE.Mesh[] = [];
  private selectionRing: THREE.Mesh;
  private hoverRing: THREE.Mesh;

  private time: TimeKey = 'day';
  private view: ViewKey = 'iso';
  private selectedId: string | null = null;
  private hoveredId: string | null = null;

  /* camera rig */
  private target = new THREE.Vector3(0, 40, 0);
  private spherical = { polar: 0.9, azimuth: 0.6, distance: 2350 };
  private goal = { polar: 0.9, azimuth: 0.6, distance: 2350 };
  private goalTarget = new THREE.Vector3(0, 40, 0);
  private autoRotate = false;

  private pointer = new THREE.Vector2(-99, -99);
  private raycaster = new THREE.Raycaster();
  /** Posed at the goal camera for zoom anchoring; see `goalGroundPoint`. */
  private scratchCamera: THREE.PerspectiveCamera | null = null;
  private dragging = false;
  private dragMoved = false;
  private lastPointer = { x: 0, y: 0 };
  private pinchStart = 0;
  private pointers = new Map<number, { x: number; y: number }>();

  /** Layout drag: a district being moved across the board. */
  private draggingDistrict: { id: string; offset: THREE.Vector3 } | null = null;
  private layoutDirty = false;
  private onLayoutChange: (points: LayoutPoint[]) => void;

  private raf = 0;
  private clock = new THREE.Clock();
  private disposed = false;
  private onPick: (id: string | null) => void;
  private onHover: (id: string | null) => void;
  private resizeObserver: ResizeObserver | null = null;
  private width = 1;
  private height = 1;

  constructor(
    private host: HTMLElement,
    opts: {
      onPick: (id: string | null) => void;
      onHover: (id: string | null) => void;
      onLayoutChange: (points: LayoutPoint[]) => void;
    },
  ) {
    this.onPick = opts.onPick;
    this.onHover = opts.onHover;
    this.onLayoutChange = opts.onLayoutChange;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(36, 1, 10, BOARD * 4.5);
    this.glowTex = glowTexture();
    this.shared = buildShared();

    /* ---- sky dome ---- */
    this.skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: new THREE.Color('#3a78d2') },
        horizon: { value: new THREE.Color('#cfe2f4') },
        bottom: { value: new THREE.Color('#8ea4b8') },
        sunDir: { value: new THREE.Vector3(0, 1, 0) },
        sunTint: { value: new THREE.Color('#fff0d0') },
        sunGlow: { value: 0 },
        sunSize: { value: 0.03 },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 top;
        uniform vec3 horizon;
        uniform vec3 bottom;
        uniform vec3 sunDir;
        uniform vec3 sunTint;
        uniform float sunGlow;
        uniform float sunSize;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          float h = d.y;
          vec3 c = h > 0.0
            ? mix(horizon, top, pow(clamp(h, 0.0, 1.0), 0.55))
            : mix(horizon, bottom, pow(clamp(-h, 0.0, 1.0), 0.4));
          // The half of the sky facing the sun glows, which is what tells you where the sun is
          // even when the disc itself is off-screen.
          float toward = max(dot(d, normalize(sunDir)), 0.0);
          c += sunTint * (pow(toward, 6.0) * 0.3 + pow(toward, 48.0) * 0.5) * sunGlow;
          // The sun itself: a disc with a hard limb, drawn in the sky so it can never be occluded
          // by the dome or lost behind a sprite's depth test. A soft glow alone reads as a colour
          // block, not as a sun.
          float ang = acos(clamp(toward, -1.0, 1.0));
          float disc = 1.0 - smoothstep(sunSize * 0.82, sunSize, ang);
          float corona = pow(toward, 900.0 / max(sunSize * 40.0, 1.0)) * 0.55;
          c = mix(c, vec3(1.0, 0.97, 0.9), clamp(disc + corona * (1.0 - disc), 0.0, 1.0) * step(0.0, h + 0.02));
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(BOARD * 2.6, 32, 20), this.skyMat);
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -10;
    this.scene.add(this.sky);

    /* ---- stars ---- */
    const starCount = 900;
    const starPos = new Float32Array(starCount * 3);
    const r = rng(5);
    for (let i = 0; i < starCount; i += 1) {
      const theta = r() * Math.PI * 2;
      const phi = Math.acos(0.08 + r() * 0.92);
      const rad = BOARD * 2.4;
      starPos[i * 3] = rad * Math.sin(phi) * Math.cos(theta);
      starPos[i * 3 + 1] = rad * Math.cos(phi);
      starPos[i * 3 + 2] = rad * Math.sin(phi) * Math.sin(theta);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    this.starMat = new THREE.PointsMaterial({
      size: 26,
      map: this.glowTex,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
    });
    this.stars = new THREE.Points(starGeo, this.starMat);
    this.stars.frustumCulled = false;
    this.scene.add(this.stars);

    /* ---- light ---- */
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const cam = this.sun.shadow.camera;
    cam.left = -BOARD * 0.62;
    cam.right = BOARD * 0.62;
    cam.top = BOARD * 0.62;
    cam.bottom = -BOARD * 0.62;
    cam.near = 200;
    cam.far = BOARD * 2.4;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 1.4;
    this.sun.shadow.radius = 3;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);
    this.scene.add(this.hemi);
    this.scene.fog = new THREE.FogExp2(0xb7cbdf, 0.00011);

    /* ---- visible sun ---- */
    this.sunHalo = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.glowTex,
        color: 0xffe2b0,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
        fog: false,
        toneMapped: false,
      }),
    );
    this.sunHalo.scale.setScalar(3600);
    this.sunHalo.renderOrder = -8;
    this.scene.add(this.sunHalo);

    this.sunDisc = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.glowTex,
        color: 0xfffaf0,
        transparent: true,
        opacity: 1,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
        fog: false,
        toneMapped: false,
      }),
    );
    this.sunDisc.scale.setScalar(900);
    this.sunDisc.renderOrder = -7;
    this.scene.add(this.sunDisc);

    /* ---- board ---- */
    // The board is a slab of earth under the turf. The paving texture only shows on the district
    // plots; everything else is the lawn and the curved roads from the landscape.
    const ground = new THREE.Mesh(
      new THREE.BoxGeometry(BOARD + 300, 40, BOARD + 300),
      new THREE.MeshStandardMaterial({ color: 0x4b7a3b, roughness: 0.96, metalness: 0 }),
    );
    ground.position.y = -20;
    ground.receiveShadow = true;
    this.scene.add(ground);

    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(BOARD + 460, 70, BOARD + 460),
      new THREE.MeshStandardMaterial({ color: 0x8f8a80, roughness: 0.7, metalness: 0.2 }),
    );
    plinth.position.y = -76;
    plinth.receiveShadow = true;
    this.scene.add(plinth);

    // A large pale apron under the board. Without it, zooming out shows the void behind the
    // plinth, which reads as a black ring around the miniature.
    const apron = new THREE.Mesh(
      new THREE.CircleGeometry(BOARD * 9, 64),
      new THREE.MeshStandardMaterial({ color: 0xa9b0b6, roughness: 1, metalness: 0 }),
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.y = -112;
    this.scene.add(apron);

    /* ---- landscape ---- */
    // Built empty here and rebuilt by `setDistricts` once the plots are known, so the lake can be
    // sited in the largest real gap and the trees can keep off the actual plots.
    this.landscape = buildLandscape(BOARD, PLOT, GRID);
    this.scene.add(this.landscape.group);

    /* ---- Tyndall beams ---- */
    const rayRng = rng(404);
    for (let i = 0; i < 10; i += 1) {
      const len = 2000 + rayRng() * 1600;
      const rTop = 26 + rayRng() * 34;
      const rBottom = 90 + rayRng() * 110;
      const geo = new THREE.CylinderGeometry(rTop, rBottom, len, 28, 1, true);
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        uniforms: {
          color: { value: new THREE.Color('#fff6dc') },
          opacity: { value: 0.08 },
          phase: { value: rayRng() * Math.PI * 2 },
          time: { value: 0 },
        },
        vertexShader: `
          varying float vAlong;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          void main() {
            vAlong = uv.y;
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vNormalView = normalize(normalMatrix * normal);
            vViewDir = normalize(-mv.xyz);
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: `
          uniform vec3 color;
          uniform float opacity;
          uniform float phase;
          uniform float time;
          varying float vAlong;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          void main() {
            // Looking through the middle of a cone means more lit haze than at its silhouette.
            float facing = abs(dot(normalize(vNormalView), normalize(vViewDir)));
            float body = pow(facing, 1.6);
            // Bright where the beam enters, gone by the ground.
            float along = smoothstep(0.0, 0.18, vAlong) * pow(1.0 - vAlong, 1.35);
            float shimmer = 0.82 + 0.18 * sin(time * 0.6 + phase + vAlong * 9.0);
            gl_FragColor = vec4(color, opacity * body * along * shimmer);
          }`,
      });
      const ray = new THREE.Mesh(geo, mat);
      ray.userData.length = len;
      ray.userData.gx = (rayRng() - 0.5) * BOARD * 0.95;
      ray.userData.gz = (rayRng() - 0.5) * BOARD * 0.95;
      ray.userData.mat = mat;
      ray.renderOrder = 5;
      this.rays.push(ray);
      this.scene.add(ray);
    }

    /* ---- rings ---- */
    this.selectionRing = new THREE.Mesh(
      new THREE.RingGeometry(PLOT * 0.66, PLOT * 0.72, 64),
      new THREE.MeshBasicMaterial({
        color: 0x52d6c0,
        transparent: true,
        opacity: 0.95,
        side: THREE.DoubleSide,
        fog: false,
      }),
    );
    this.selectionRing.rotation.x = -Math.PI / 2;
    this.selectionRing.position.y = 3;
    this.selectionRing.visible = false;
    this.scene.add(this.selectionRing);

    this.hoverRing = new THREE.Mesh(
      new THREE.RingGeometry(PLOT * 0.7, PLOT * 0.73, 64),
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.4,
        side: THREE.DoubleSide,
        fog: false,
      }),
    );
    this.hoverRing.rotation.x = -Math.PI / 2;
    this.hoverRing.position.y = 2.6;
    this.hoverRing.visible = false;
    this.scene.add(this.hoverRing);

    /* ---- post ---- */
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.3, 0.5, 0.9);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.applyTime(TIMES.day, true);
    this.applyView('iso', true);
    this.bind();
    this.resize();
    this.loop();
  }

  /* ------------------------------------------------------------------ data */

  setDistricts(list: DistrictInput[]): void {
    for (const d of this.districts.values()) this.scene.remove(d.root);
    this.districts.clear();
    // Only the plates go: the agents' thought bubbles share this scene and must survive a rebuild
    // of the districts, otherwise every refresh would silently drop them.
    for (const plate of this.plates) this.plateScene.remove(plate);
    this.plates = [];
    this.pickables = this.pickables.filter((o) => o.userData.agentId !== undefined);

    // The landscape depends on where the plots are — the lake goes in the largest gap and the
    // trees keep off the plots — so it is rebuilt here, but only when the layout actually moved.
    // Rebuilding on every refresh would restart the birds and the ducks.
    const plots = list.map((input) => ({
      x: (input.nx - 0.5) * (BOARD - PLOT * 1.1),
      z: (input.ny - 0.5) * (BOARD - PLOT * 1.1),
    }));
    const key = plots.map((p) => `${Math.round(p.x)},${Math.round(p.z)}`).join('|');
    if (key !== this.landscapeKey) {
      this.landscapeKey = key;
      this.scene.remove(this.landscape.group);
      this.landscape.group.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry !== undefined) mesh.geometry.dispose();
      });
      this.landscape = buildLandscape(BOARD, PLOT, GRID, plots);
      this.scene.add(this.landscape.group);
      this.applyTime(TIMES[this.time], false);
      this.reframe = true;
    }

    for (const input of list) {
      const root = new THREE.Group();
      const x = (input.nx - 0.5) * (BOARD - PLOT * 1.1);
      const z = (input.ny - 0.5) * (BOARD - PLOT * 1.1);
      root.position.set(x, 0, z);
      root.userData.id = input.id;

      const tone = toneColor(input.health);
      // The plot is a paved yard, the one hard surface on an otherwise green board. Its outline is
      // a rounded blob rather than a square, so the board does not read as a grid of tiles, and the
      // building is rotated to match.
      const yaw = (hash(input.slug) % 628) / 100;
      const plotGeo = plotGeometry(PLOT * 0.56, hash(input.slug) ^ 0x9e37, 4);
      const slab = new THREE.Mesh(
        plotGeo,
        new THREE.MeshStandardMaterial({ map: groundTexture(), roughness: 0.9, metalness: 0.03 }),
      );
      slab.rotation.x = -Math.PI / 2;
      slab.rotation.z = yaw;
      slab.position.y = 0;
      slab.receiveShadow = true;
      root.add(slab);

      const frame = new THREE.Mesh(
        plotGeometry(PLOT * 0.56 + 5, hash(input.slug) ^ 0x9e37, 4.6),
        new THREE.MeshStandardMaterial({
          color: 0x2a313b,
          roughness: 0.6,
          metalness: 0.4,
          emissive: new THREE.Color(tone),
          emissiveIntensity: 0.35,
        }),
      );
      frame.rotation.x = -Math.PI / 2;
      frame.rotation.z = yaw;
      // The rim has to finish *below* the paving, or it buries it: -1 + 4.6 = 3.6 < 4.
      frame.position.y = -1;
      root.add(frame);

      const built = buildDistrict(
        kitForSlug(input.slug),
        PLOT * 0.84,
        hash(input.slug),
        this.shared,
      );
      built.group.position.y = 4;
      built.group.rotation.y = yaw;
      root.add(built.group);

      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(5, 14, 14),
        new THREE.MeshBasicMaterial({ color: tone }),
      );
      beacon.position.set(0, built.height + 14, 0);
      root.add(beacon);

      // A soft marker column over the district, drawn with the same volumetric shader as the sky
      // beams so it reads as light rather than as a rod. Only districts with someone in them get
      // one: a column over an empty plot would imply activity that is not there.
      const beamMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        uniforms: {
          color: { value: new THREE.Color(tone) },
          opacity: { value: input.workers > 0 ? 0.5 : 0 },
          time: { value: 0 },
        },
        vertexShader: `
          varying float vAlong;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          void main() {
            vAlong = uv.y;
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vNormalView = normalize(normalMatrix * normal);
            vViewDir = normalize(-mv.xyz);
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: `
          uniform vec3 color;
          uniform float opacity;
          uniform float time;
          varying float vAlong;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          void main() {
            float facing = abs(dot(normalize(vNormalView), normalize(vViewDir)));
            float body = pow(facing, 1.4);
            float along = smoothstep(0.0, 0.08, vAlong) * pow(1.0 - vAlong, 1.8);
            gl_FragColor = vec4(color, opacity * body * along);
          }`,
      });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(16, 30, 360, 24, 1, true), beamMat);
      beam.position.set(0, built.height + 14 + 180, 0);
      beam.renderOrder = 4;
      beam.userData.baseOpacity = input.workers > 0 ? 0.5 : 0;
      root.add(beam);

      const plate = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: labelTexture(input.name, input.slug, tone),
          transparent: true,
          depthWrite: false,
          fog: false,
          toneMapped: false,
        }),
      );
      plate.scale.set(260, 81, 1);
      plate.position.set(x, built.height + 78, z);
      plate.renderOrder = 6;
      this.plateScene.add(plate);
      this.plates.push(plate);

      // An invisible pick volume, so clicking the skyline or the empty plot both work. The mesh
      // stays `visible` with no colour and no depth, because a raycaster skips invisible objects.
      const hit = new THREE.Mesh(
        new THREE.BoxGeometry(PLOT, Math.max(built.height, 60), PLOT),
        new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false }),
      );
      hit.position.y = Math.max(built.height, 60) / 2;
      hit.userData.id = input.id;
      root.add(hit);
      this.pickables.push(hit);

      this.scene.add(root);
      this.districts.set(input.id, {
        root,
        beacon,
        beam,
        frame,
        mats: built.windowMats,
        height: built.height,
      });
    }
    this.applyTime(TIMES[this.time], false);
    // Reframe only once the districts are in place. `applyView` measures the city to fit it, so
    // calling it before the loop above would frame an empty board.
    if (this.reframe) {
      this.reframe = false;
      if (this.selectedId === null) this.applyView(this.view, false);
    }
  }

  /**
   * Rooftop work panels, one per region that has something to say.
   *
   * The panels live in the plate scene so bloom cannot wash the text out, which means the board has
   * to carry them by hand: they follow the roof they belong to, including while a district is being
   * dragged. A region with nothing to show gets no panel rather than an empty one.
   */
  setWork(list: RegionWork[]): void {
    const seen = new Set<string>();
    for (const work of list) {
      if (work.lines.length === 0 && !work.busy) continue;
      const district = this.districts.get(work.regionId);
      if (district === undefined) continue;
      seen.add(work.regionId);
      const existing = this.workPanels.get(work.regionId);
      if (existing === undefined) {
        const panel = buildWorkPanel(work);
        this.plateScene.add(panel.sprite);
        this.workPanels.set(work.regionId, panel);
      } else {
        updateWorkPanel(existing, work);
      }
    }
    for (const [id, panel] of this.workPanels) {
      if (seen.has(id)) continue;
      this.plateScene.remove(panel.sprite);
      panel.texture.dispose();
      this.workPanels.delete(id);
    }
  }

  setAgents(list: AgentState[]): void {
    const r = rng(88);
    const seen = new Set<string>();

    for (const state of list) {
      seen.add(state.id);
      const existing = this.agents.get(state.id);
      const district = state.districtId === null ? null : this.districts.get(state.districtId);
      const target = this.agentSpot(state, list.indexOf(state));

      if (existing === undefined) {
        const visual = buildAgent(state, r);
        visual.root.position.copy(target);
        visual.from.copy(target);
        visual.to.copy(target);
        this.scene.add(visual.root);
        // The thought bubble is drawn after post-processing so bloom cannot wash its text out;
        // it has to live in the plate scene and be positioned by hand.
        visual.root.remove(visual.bubble);
        this.plateScene.add(visual.bubble);
        this.bubbles.set(state.id, visual.bubble);
        const hit = new THREE.Mesh(
          new THREE.CylinderGeometry(16, 16, 40, 10),
          new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false }),
        );
        hit.position.y = 20;
        hit.userData.agentId = state.id;
        visual.root.add(hit);
        this.pickables.push(hit);
        paintBubble(visual, state);
        this.agents.set(state.id, { visual, state });
        continue;
      }

      // A region change is a walk, not a teleport: that movement is the point of the board.
      if (existing.state.districtId !== state.districtId) {
        walkTo(existing.visual, target);
        if (district !== null && district !== undefined) {
          // a light trail from the old region to the new one
          this.addTrail(existing.visual.from, target);
        }
      }
      existing.state = state;
      if (
        existing.visual.lastStep !== state.step ||
        existing.visual.lastActivity !== state.activity
      ) {
        paintBubble(existing.visual, state);
        existing.visual.lastStep = state.step;
        existing.visual.lastActivity = state.activity;
      }
    }

    for (const [id, entry] of this.agents) {
      if (seen.has(id)) continue;
      this.scene.remove(entry.visual.root);
      const bubble = this.bubbles.get(id);
      if (bubble !== undefined) this.plateScene.remove(bubble);
      this.bubbles.delete(id);
      this.agents.delete(id);
      this.pickables = this.pickables.filter((o) => o.userData.agentId !== id);
    }
  }

  private agentSpot(state: AgentState, index: number): THREE.Vector3 {
    const district = state.districtId === null ? null : this.districts.get(state.districtId);
    if (district !== null && district !== undefined) {
      // Stand on the plot's front apron, in front of the building. The kit occupies the middle of
      // the plot, so an agent placed on a radius around the centre would be inside it.
      const lane = (index % 3) - 1;
      return new THREE.Vector3(
        district.root.position.x + lane * 78,
        4,
        district.root.position.z + PLOT * 0.42,
      );
    }
    // Not in any region: line them up on the apron at the board's edge.
    return new THREE.Vector3(-BOARD / 2 + 120 + index * 70, 4, BOARD / 2 - 90);
  }

  /** A fading line from where an agent left to where it arrived. */
  private addTrail(from: THREE.Vector3, to: THREE.Vector3): void {
    const mid = from.clone().lerp(to, 0.5);
    mid.y = Math.max(from.y, to.y) + 160;
    const curve = new THREE.QuadraticBezierCurve3(from, mid, to);
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, 40, 2.2, 6, false),
      new THREE.MeshBasicMaterial({
        color: 0x52d6c0,
        transparent: true,
        opacity: 0.75,
        depthWrite: false,
        fog: false,
      }),
    );
    tube.userData.born = this.clock.elapsedTime;
    this.scene.add(tube);
  }

  /* ------------------------------------------------------------------ setters */

  setTime(time: TimeKey): void {
    this.time = time;
    this.applyTime(TIMES[time], false);
    // "追光" aims at the sun, so the aim has to follow the sun when the time of day changes.
    if (VIEWS[this.view].faceSun === true) this.applyView(this.view, false);
  }

  setView(view: ViewKey): void {
    this.view = view;
    this.applyView(view, false);
  }

  select(id: string | null): void {
    this.selectedId = id;
    if (id === null) {
      this.selectionRing.visible = false;
      // Closing the card puts the camera back where it was before the click. Without this the
      // camera stays parked on the district that was just closed, and the board looks lost.
      this.applyView(this.view, false);
      return;
    }
    const d = this.districts.get(id);
    if (d === undefined) return;
    this.selectionRing.position.set(d.root.position.x, 3, d.root.position.z);
    this.selectionRing.visible = true;
    this.goalTarget.set(d.root.position.x, 60, d.root.position.z);
    this.goal.distance = Math.min(this.goal.distance, 1500);
  }

  get selected(): string | null {
    return this.selectedId;
  }

  resetView(): void {
    this.applyView(this.view, false);
  }

  /** Layout as the board currently has it, for saving. */
  layout(): LayoutPoint[] {
    const out: LayoutPoint[] = [];
    for (const [id, d] of this.districts) {
      out.push({
        region_id: id,
        x: Math.round((d.root.position.x / (BOARD - PLOT * 1.1)) * 1000) / 1000,
        y: Math.round((d.root.position.z / (BOARD - PLOT * 1.1)) * 1000) / 1000,
      });
    }
    return out;
  }

  get layoutChanged(): boolean {
    return this.layoutDirty;
  }

  clearLayoutDirty(): void {
    this.layoutDirty = false;
  }

  /** Screen-space anchors for the HUD: where each district's plate currently is. */
  projectLabels(): ScreenPoint[] {
    const out: ScreenPoint[] = [];
    const v = new THREE.Vector3();
    for (const [id, d] of this.districts) {
      v.set(d.root.position.x, d.root.userData.plateY ?? 200, d.root.position.z);
      v.project(this.camera);
      out.push({
        id,
        x: (v.x * 0.5 + 0.5) * this.width,
        y: (-v.y * 0.5 + 0.5) * this.height,
        visible: v.z < 1 && v.z > -1,
      });
    }
    return out;
  }

  /** Screen position of a district's plot centre — used by the e2e script to click a real plot. */
  projectDistrict(id: string): { x: number; y: number } | null {
    const d = this.districts.get(id);
    if (d === undefined) return null;
    const v = new THREE.Vector3(d.root.position.x, 30, d.root.position.z).project(this.camera);
    return { x: (v.x * 0.5 + 0.5) * this.width, y: (-v.y * 0.5 + 0.5) * this.height };
  }

  /** Screen position of an agent, so the console can anchor a panel to it. */
  projectAgent(id: string): { x: number; y: number } | null {
    const entry = this.agents.get(id);
    if (entry === undefined) return null;
    const v = entry.visual.root.position.clone();
    v.y += 30;
    v.project(this.camera);
    return { x: (v.x * 0.5 + 0.5) * this.width, y: (-v.y * 0.5 + 0.5) * this.height };
  }

  /* ------------------------------------------------------------------ internals */

  private applyTime(p: (typeof TIMES)[TimeKey], immediate: boolean): void {
    const elev = THREE.MathUtils.degToRad(p.sunElevation);
    const az = THREE.MathUtils.degToRad(p.sunAzimuth);
    const dist = BOARD * 1.15;
    this.sun.position.set(
      Math.cos(elev) * Math.sin(az) * dist,
      Math.sin(elev) * dist,
      Math.cos(elev) * Math.cos(az) * dist,
    );
    this.sun.target.position.set(0, 0, 0);
    this.sun.color.set(p.sunColor);
    this.sun.intensity = p.sunIntensity;
    this.hemi.color.set(p.hemiSky);
    this.hemi.groundColor.set(p.hemiGround);
    this.hemi.intensity = p.hemiIntensity;

    const fog = this.scene.fog as THREE.FogExp2;
    fog.color.set(p.fogColor);
    fog.density = p.fogDensity;

    const skyUniforms = this.skyMat.uniforms as Record<
      'top' | 'horizon' | 'bottom' | 'sunDir' | 'sunTint' | 'sunGlow' | 'sunSize',
      { value: THREE.Color | THREE.Vector3 | number }
    >;
    (skyUniforms.top.value as THREE.Color).set(p.skyTop);
    (skyUniforms.horizon.value as THREE.Color).set(p.skyHorizon);
    (skyUniforms.bottom.value as THREE.Color).set(p.skyBottom);
    (skyUniforms.sunTint.value as THREE.Color).set(p.sunColor);
    skyUniforms.sunGlow.value = p.sunHalo;
    // Angular radius of the sun disc in radians. `sunDisc` is a multiplier on a base that reads as
    // a sun at board scale: the real sun is 0.27° across, far too small to see here.
    skyUniforms.sunSize.value = 0.034 * p.sunDisc;

    this.renderer.toneMappingExposure = p.exposure;
    this.bloom.strength = p.bloomStrength;
    this.bloom.radius = p.bloomRadius;
    this.bloom.threshold = p.bloomThreshold;
    this.starMat.opacity = p.stars * 0.9;
    this.landscape.setReflect(p.waterReflect);
    this.landscape.setLight(p.waterLight);

    for (const d of this.districts.values()) {
      for (const m of d.mats) m.emissiveIntensity = p.windowGlow;
      (d.frame.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.25 + p.trimGlow * 0.5;
      const beamUniforms = (d.beam.material as THREE.ShaderMaterial).uniforms as Record<
        string,
        { value: number }
      >;
      const base = (d.beam.userData.baseOpacity as number | undefined) ?? 0;
      beamUniforms.opacity!.value = base * (0.5 + p.trimGlow * 0.45);
    }
    this.shared.accent.emissiveIntensity = 0.25 + p.trimGlow * 0.6;

    // Beams lean along the sun direction and start from the sunward side of the board, so they
    // read as shafts of light arriving from the sun rather than as columns standing on the board.
    const dir = new THREE.Vector3().copy(this.sun.position).normalize();
    const up = new THREE.Vector3(0, 1, 0);
    const beamsOn = p.rayOpacity > 0.001;
    this.rays.forEach((ray) => {
      ray.visible = beamsOn;
      ray.quaternion.setFromUnitVectors(up, dir);
      const len = (ray.userData.length as number) ?? 2600;
      const gx = (ray.userData.gx as number) ?? 0;
      const gz = (ray.userData.gz as number) ?? 0;
      ray.position.set(gx, 0, gz).addScaledVector(dir, len * 0.5);
      const mat = ray.userData.mat as THREE.ShaderMaterial;
      const uniforms = mat.uniforms as Record<'color' | 'opacity' | 'time', { value: unknown }>;
      (uniforms.color.value as THREE.Color).set(p.rayColor);
      uniforms.opacity.value = p.rayOpacity;
    });

    // The sun sits on the far side of the sky dome along the light direction.
    const sunPos = dir.clone().multiplyScalar(BOARD * 2.1);
    (this.skyMat.uniforms.sunDir as { value: THREE.Vector3 }).value.copy(dir);
    this.sunDisc.position.copy(sunPos);
    this.sunHalo.position.copy(sunPos);
    // The sky shader draws the disc itself; these two sprites only add the bloom-worthy core and a
    // wide soft veil around it. They used to be an order of magnitude larger, which blew the whole
    // frame out to white once the camera actually faced the sun.
    this.sunDisc.scale.setScalar(240 * p.sunDisc);
    this.sunHalo.scale.setScalar(1500 * p.sunHalo);
    (this.sunDisc.material as THREE.SpriteMaterial).color
      .set(p.sunColor)
      .lerp(new THREE.Color('#ffffff'), 0.55);
    (this.sunDisc.material as THREE.SpriteMaterial).opacity = 0.9;
    (this.sunHalo.material as THREE.SpriteMaterial).color.set(p.sunColor);
    (this.sunHalo.material as THREE.SpriteMaterial).opacity = 0.1 + p.sunHalo * 0.16;

    if (immediate) {
      this.spherical = { ...this.goal };
    }
  }

  private applyView(view: ViewKey, immediate: boolean): void {
    const v = VIEWS[view];
    this.goal.polar = THREE.MathUtils.degToRad(v.polar);
    this.goal.azimuth = THREE.MathUtils.degToRad(v.azimuth);
    // Aim at the middle of what is built, not at the board centre. The city does not sit in the
    // middle of the board any more — the outer ring is empty — so a board-centred view wastes half
    // the frame on grass.
    const c = this.contentCentre();
    const reach = this.contentRadius();
    this.goalTarget.set(c.x, 40, c.y);
    // Frame the city. The content is a flat disc on the ground seen from an angle, not a sphere,
    // so the distance is solved for the disc: at polar angle φ the disc's extent along the view
    // direction is r·cosφ (foreshortened) and across it is r, and both have to fit the frustum.
    const halfV = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const halfH = Math.atan(Math.tan(halfV) * this.camera.aspect);
    const polar = this.goal.polar;
    const across = reach / Math.sin(Math.min(halfV, halfH));
    const along = (reach * Math.max(0.25, Math.cos(polar))) / Math.sin(halfV);
    this.goal.distance = THREE.MathUtils.clamp(
      Math.max(across, along) * v.distance,
      ZOOM_MIN,
      ZOOM_MAX,
    );
    if (v.faceSun === true) {
      // Stand on the far side of the board from the sun, so the sun is in front of the lens. The
      // camera sits at target + d·sinφ·(sinθ, cosθ) and looks back at the target, so its view
      // direction is −(sinθ, cosθ): for the sun at azimuth `az` to be in front, θ must be az + π.
      const p = TIMES[this.time];
      const az = THREE.MathUtils.degToRad(p.sunAzimuth);
      const elev = THREE.MathUtils.degToRad(p.sunElevation);
      this.goal.azimuth = az + Math.PI;
      // Tilt just under the sun so the disc sits in the upper part of the frame over the skyline
      // rather than dead centre behind the buildings. The camera has to stay above the board, so
      // a high sun (midday, and the moon at night) simply cannot be framed — that is honest, not a
      // bug: 追光 is the low-sun view.
      this.goal.polar = THREE.MathUtils.clamp(Math.PI / 2 + elev - 0.16, 0.2, 1.55);
    }
    this.autoRotate = v.autoRotate;
    if (immediate) {
      this.spherical = { ...this.goal };
      this.target.copy(this.goalTarget);
    }
  }

  /**
   * Radius of what has to fit in frame: the city, plus the lake if it is near enough to matter.
   *
   * The camera aims at the city, not at the lake. The lake is sited in the emptiest part of the
   * board, which can be a long way out, and centring the view on it pushed the city off screen.
   */
  private contentRadius(): number {
    const c = this.contentCentre();
    let r = 0;
    for (const d of this.districts.values()) {
      r = Math.max(r, Math.hypot(d.root.position.x - c.x, d.root.position.z - c.y) + PLOT * 0.6);
    }
    const lake = this.landscape.lakeCentre;
    const lakeReach = Math.hypot(lake.x - c.x, lake.y - c.y) + BOARD * 0.075;
    // include the lake only if it is within a comfortable margin of the city, so the view stays on
    // the city rather than zooming out to fit a distant lake
    if (lakeReach < r * 1.6) r = Math.max(r, lakeReach);
    // an empty board still has to frame something
    return Math.max(r, PLOT * 2.2);
  }

  /** Middle of the built city, as a point on the board plane. */
  private contentCentre(): THREE.Vector2 {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const d of this.districts.values()) {
      minX = Math.min(minX, d.root.position.x - PLOT * 0.6);
      maxX = Math.max(maxX, d.root.position.x + PLOT * 0.6);
      minZ = Math.min(minZ, d.root.position.z - PLOT * 0.6);
      maxZ = Math.max(maxZ, d.root.position.z + PLOT * 0.6);
    }
    if (minX === Infinity) return new THREE.Vector2(0, 0);
    return new THREE.Vector2((minX + maxX) / 2, (minZ + maxZ) / 2);
  }

  private bind(): void {
    const el = this.renderer.domElement;
    el.style.touchAction = 'none';
    el.style.display = 'block';
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointercancel', this.onUp);
    el.addEventListener('pointerleave', this.onLeave);
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('contextmenu', this.onContext);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
  }

  private onContext = (e: Event): void => {
    e.preventDefault();
  };

  private onDown = (e: PointerEvent): void => {
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      /* no capture available */
    }
    if (this.pointers.size === 1) {
      this.dragging = true;
      this.dragMoved = false;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.autoRotate = false;

      // Alt-drag (or a drag that starts on the selected district) moves that district.
      const rect = this.renderer.domElement.getBoundingClientRect();
      this.pointer.set(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const hit = this.pick();
      const id = hit?.kind === 'district' ? hit.id : null;
      if (id !== null && (e.altKey || id === this.selectedId)) {
        const d = this.districts.get(id);
        const ground = this.groundPoint();
        if (d !== undefined && ground !== null) {
          this.draggingDistrict = {
            id,
            offset: new THREE.Vector3().subVectors(d.root.position, ground),
          };
        }
      }
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinchStart = Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
    }
  };

  private onMove = (e: PointerEvent): void => {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );

    if (this.pointers.has(e.pointerId))
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
      if (this.pinchStart > 0 && dist > 1) {
        const rect = this.renderer.domElement.getBoundingClientRect();
        const mid = { x: ((a?.x ?? 0) + (b?.x ?? 0)) / 2, y: ((a?.y ?? 0) + (b?.y ?? 0)) / 2 };
        this.pointer.set(
          ((mid.x - rect.left) / rect.width) * 2 - 1,
          -((mid.y - rect.top) / rect.height) * 2 + 1,
        );
        // same exact solve as the wheel: keep the board point under the pinch midpoint fixed
        const next = THREE.MathUtils.clamp(
          this.goal.distance * (this.pinchStart / dist),
          ZOOM_MIN,
          ZOOM_MAX,
        );
        const ray = this.goalRay();
        if (ray !== null && Math.abs(ray.dir.y) > 1e-4) {
          const { polar, azimuth } = this.goal;
          const ux = Math.sin(polar) * Math.sin(azimuth);
          const uy = Math.cos(polar);
          const uz = Math.sin(polar) * Math.cos(azimuth);
          const s = (ray.point.y - this.goalTarget.y - next * uy) / ray.dir.y;
          const lim = BOARD / 2;
          this.goalTarget.x = THREE.MathUtils.clamp(
            ray.point.x - s * ray.dir.x - next * ux,
            -lim,
            lim,
          );
          this.goalTarget.z = THREE.MathUtils.clamp(
            ray.point.z - s * ray.dir.z - next * uz,
            -lim,
            lim,
          );
        }
        this.goal.distance = next;
      }
      this.pinchStart = dist;
      return;
    }

    if (this.draggingDistrict !== null) {
      const ground = this.groundPoint();
      if (ground !== null) {
        const d = this.districts.get(this.draggingDistrict.id);
        if (d !== undefined) {
          const next = ground.add(this.draggingDistrict.offset);
          const lim = BOARD / 2 - PLOT / 2;
          d.root.position.x = THREE.MathUtils.clamp(next.x, -lim, lim);
          d.root.position.z = THREE.MathUtils.clamp(next.z, -lim, lim);
          this.layoutDirty = true;
          this.dragMoved = true;
          this.syncPlates();
        }
      }
      return;
    }

    if (this.dragging) {
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.dragMoved = true;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      if (e.buttons === 2 || e.shiftKey) {
        const panScale = this.spherical.distance * 0.0011;
        const sin = Math.sin(this.spherical.azimuth);
        const cos = Math.cos(this.spherical.azimuth);
        this.goalTarget.x -= (dx * cos + dy * sin) * panScale;
        this.goalTarget.z -= (-dx * sin + dy * cos) * panScale;
        this.goalTarget.x = THREE.MathUtils.clamp(this.goalTarget.x, -BOARD / 2, BOARD / 2);
        this.goalTarget.z = THREE.MathUtils.clamp(this.goalTarget.z, -BOARD / 2, BOARD / 2);
      } else {
        this.goal.azimuth -= dx * 0.0052;
        this.goal.polar = THREE.MathUtils.clamp(this.goal.polar - dy * 0.0042, 0.06, 1.5);
      }
      return;
    }

    const hit = this.pick();
    const id = hit?.kind === 'district' ? hit.id : null;
    if (id !== this.hoveredId) {
      this.hoveredId = id;
      this.onHover(id);
      this.renderer.domElement.style.cursor = id === null ? 'grab' : 'pointer';
      if (id === null) {
        this.hoverRing.visible = false;
      } else {
        const d = this.districts.get(id);
        if (d !== undefined) {
          this.hoverRing.position.set(d.root.position.x, 2.6, d.root.position.z);
          this.hoverRing.visible = true;
        }
      }
    }
  };

  private onUp = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinchStart = 0;

    if (this.draggingDistrict !== null) {
      this.draggingDistrict = null;
      this.dragging = false;
      if (this.layoutDirty) this.onLayoutChange(this.layout());
      return;
    }

    if (!this.dragging) return;
    this.dragging = false;
    if (this.dragMoved) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const hit = this.pickNear();
    this.onPick(hit === null ? null : hit.id);
  };

  private onLeave = (): void => {
    this.pointer.set(-99, -99);
    if (this.hoveredId !== null) {
      this.hoveredId = null;
      this.onHover(null);
      this.hoverRing.visible = false;
    }
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const k = e.deltaY > 0 ? 1.1 : 1 / 1.1;
    // Zoom towards the cursor: the point on the board under the pointer has to stay under the
    // pointer. With a fixed look-at target the board slides away from whatever you were pointing
    // at, which is why zooming felt like it needed a click to re-centre.
    //
    // Zooming does not turn the camera, so the world direction of the ray through the cursor — call
    // it w — is unchanged. The anchor A is where that ray meets the board. We need a new eye
    // position on the line through A along w, at the new height, which fixes the new target exactly:
    //
    //   eye' = A − s·w          (on the anchor's ray)
    //   eye' = T' + d'·u        (u = target→eye unit vector, unchanged by the zoom)
    //   ⇒ s = (A.y − T.y − d'·u.y) / w.y,  T' = A − s·w − d'·u
    //
    // Scaling the target offset by the zoom ratio instead, which is the tempting shortcut, is only
    // an approximation and leaves the point drifting a dozen pixels.
    const next = THREE.MathUtils.clamp(this.goal.distance * k, ZOOM_MIN, ZOOM_MAX);
    const ray = this.goalRay();
    if (ray !== null && Math.abs(ray.dir.y) > 1e-4) {
      const { polar, azimuth } = this.goal;
      const ux = Math.sin(polar) * Math.sin(azimuth);
      const uy = Math.cos(polar);
      const uz = Math.sin(polar) * Math.cos(azimuth);
      const s = (ray.point.y - this.goalTarget.y - next * uy) / ray.dir.y;
      const lim = BOARD / 2;
      this.goalTarget.x = THREE.MathUtils.clamp(ray.point.x - s * ray.dir.x - next * ux, -lim, lim);
      this.goalTarget.z = THREE.MathUtils.clamp(ray.point.z - s * ray.dir.z - next * uz, -lim, lim);
    }
    this.goal.distance = next;
    this.autoRotate = false;
  };

  /**
   * The pointer's ray as seen from the camera the rig is easing *towards*, and where it meets the
   * board.
   *
   * A burst of wheel ticks arrives faster than the camera eases, so anchoring each tick against
   * the live camera accumulates error. A scratch camera is posed at the goal and uses the same
   * projection, so the anchor is the point the cursor will be over once the camera settles.
   */
  private goalRay(): { dir: THREE.Vector3; point: THREE.Vector3 } | null {
    const { polar, azimuth, distance } = this.goal;
    const cam = this.scratchCamera ?? (this.scratchCamera = this.camera.clone());
    cam.aspect = this.camera.aspect;
    cam.fov = this.camera.fov;
    cam.position.set(
      this.goalTarget.x + distance * Math.sin(polar) * Math.sin(azimuth),
      this.goalTarget.y + distance * Math.cos(polar),
      this.goalTarget.z + distance * Math.sin(polar) * Math.cos(azimuth),
    );
    cam.lookAt(this.goalTarget);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    this.raycaster.setFromCamera(this.pointer, cam);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const point = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(plane, point)) return null;
    return { dir: this.raycaster.ray.direction.clone(), point };
  }

  /** Where the pointer ray meets the board surface. */
  private groundPoint(): THREE.Vector3 | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const point = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(plane, point) ? point : null;
  }

  /** Name plates live in their own scene, so they have to follow a dragged district by hand. */
  private syncPlates(): void {
    let i = 0;
    for (const [, d] of this.districts) {
      const plate = this.plates[i];
      if (plate !== undefined) {
        plate.position.set(d.root.position.x, d.height + 78, d.root.position.z);
      }
      i += 1;
    }
  }

  private pick(): { kind: 'district' | 'agent'; id: string } | null {
    if (this.pointer.x < -1 || this.pointer.x > 1) return null;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    const first = hits[0];
    if (first === undefined) return null;
    const agentId = first.object.userData.agentId as string | undefined;
    if (agentId !== undefined) return { kind: 'agent', id: agentId };
    const id = first.object.userData.id as string | undefined;
    return id === undefined ? null : { kind: 'district', id };
  }

  /**
   * A click that lands on bare ground picks the nearest district, but only within one plot's
   * reach. Beyond that the click is on the open board and clears the selection instead of
   * selecting something far away.
   */
  private pickNear(): { kind: 'district' | 'agent'; id: string } | null {
    const direct = this.pick();
    if (direct !== null) return direct;
    const point = this.groundPoint();
    if (point === null) return null;
    let best: string | null = null;
    let bestDist = PLOT * 0.75;
    for (const [id, d] of this.districts) {
      const dist = Math.hypot(point.x - d.root.position.x, point.z - d.root.position.z);
      if (dist < bestDist) {
        bestDist = dist;
        best = id;
      }
    }
    return best === null ? null : { kind: 'district', id: best };
  }

  private resize(): void {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    // Resizing a WebGL canvas clears it to transparent, and the stage behind it is near-white. Any
    // resize that fires mid-drag — a scrollbar appearing, the HUD wrapping, a layout reflow — shows
    // as a one-frame white flash. So a resize only does anything when the size really changed, and
    // a frame is rendered immediately after it rather than waiting for the next rAF tick.
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloom.resolution.set(w, h);
    this.renderFrame();
  }

  private loop = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const t = this.clock.elapsedTime;

    if (this.autoRotate) this.goal.azimuth += dt * 0.12;

    const ease = 1 - Math.exp(-dt * 6);
    this.spherical.polar += (this.goal.polar - this.spherical.polar) * ease;
    this.spherical.azimuth += (this.goal.azimuth - this.spherical.azimuth) * ease;
    this.spherical.distance += (this.goal.distance - this.spherical.distance) * ease;
    // The look-at target has to converge faster than the distance does. If it lags, a zoom towards
    // the cursor drifts: the anchor point slides off the cursor while the camera is still easing.
    const targetEase = 1 - Math.exp(-dt * 14);
    this.target.lerp(this.goalTarget, targetEase);

    const { polar, azimuth, distance } = this.spherical;
    this.camera.position.set(
      this.target.x + distance * Math.sin(polar) * Math.sin(azimuth),
      this.target.y + distance * Math.cos(polar),
      this.target.z + distance * Math.sin(polar) * Math.cos(azimuth),
    );
    this.camera.lookAt(this.target);
    // The sky dome follows the camera so its lower half can never enter the frame as a dark ring.
    this.sky.position.copy(this.camera.position);

    let i = 0;
    for (const [, d] of this.districts) {
      i += 1;
      const pulse = 0.75 + Math.sin(t * 2.2 + i * 1.3) * 0.25;
      d.beacon.scale.setScalar(0.8 + pulse * 0.4);
    }
    for (const [, entry] of this.agents) {
      animateAgent(entry.visual, entry.state, t, dt);
    }
    for (const [, panel] of this.workPanels) {
      animateWorkPanel(panel, t, dt);
    }
    this.landscape.update(t);

    for (const ray of this.rays) {
      if (!ray.visible) continue;
      const mat = ray.userData.mat as THREE.ShaderMaterial;
      (mat.uniforms.time as { value: number }).value = t;
    }

    // trails fade out
    const expired: THREE.Object3D[] = [];
    this.scene.traverse((o) => {
      const born = o.userData.born as number | undefined;
      if (born === undefined) return;
      const age = t - born;
      if (age > 6) {
        expired.push(o);
        return;
      }
      (o as THREE.Mesh).material = (o as THREE.Mesh).material;
      ((o as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.75 * (1 - age / 6);
    });
    for (const o of expired) this.scene.remove(o);

    if (this.selectionRing.visible) {
      this.selectionRing.rotation.z = t * 0.35;
    }

    this.renderFrame();
  };

  /**
   * One frame: the scene through the composer, then the plates and bubbles on top.
   *
   * Separate from `loop` so a resize can repaint in the same task that cleared the canvas. If it
   * waited for the next rAF tick there would be a frame where the canvas is blank.
   */
  private renderFrame(): void {
    this.composer.render();

    // Name plates are drawn after the composer, so the bloom pass cannot wash the text out at
    // night. Depth still comes from the scene, so a plate behind a tower stays behind it.
    for (const plate of this.plates) {
      const dist = plate.position.distanceTo(this.camera.position);
      // Fade a plate out as the camera closes on it: at street level a plate two metres from the
      // lens would cover the view it is meant to label.
      const fade = THREE.MathUtils.smoothstep(dist, 700, 1300);
      (plate.material as THREE.SpriteMaterial).opacity = fade;
      plate.visible = this.showPlates && fade > 0.02;
    }
    // Rooftop work panels: above the name plate, sized in screen terms so the ticker is readable
    // from the default camera and does not become a wall of text up close.
    for (const [id, panel] of this.workPanels) {
      const d = this.districts.get(id);
      if (d === undefined) continue;
      const p = d.root.position;
      panel.sprite.position.set(p.x, d.height + 78, p.z);
      const dist = panel.sprite.position.distanceTo(this.camera.position);
      const w = THREE.MathUtils.clamp(dist * 0.19, 240, 620);
      const h = w * (192 / 512);
      panel.sprite.scale.set(w, h, 1);
      // sits above the name plate, which is 81 tall at the same distance scale
      panel.sprite.position.y = d.height + 78 + 81 * 0.5 + h * 0.5 + 12;
      const mat = panel.sprite.material as THREE.SpriteMaterial;
      mat.opacity = THREE.MathUtils.smoothstep(dist, 260, 620);
      panel.sprite.visible = this.showWork && mat.opacity > 0.02;
    }
    // Thought bubbles live in the same late scene, so they have to be carried by hand: the agent
    // walks, and its bubble has to stay over its head. They are sized in screen terms rather than
    // world terms, otherwise a readable bubble up close is a speck from the default camera.
    for (const [id, entry] of this.agents) {
      const bubble = this.bubbles.get(id);
      if (bubble === undefined) continue;
      const p = entry.visual.root.position;
      bubble.position.set(p.x, p.y, p.z);
      const dist = bubble.position.distanceTo(this.camera.position);
      const w = THREE.MathUtils.clamp(dist * 0.062, 78, 210);
      const h = w * 0.3125;
      bubble.scale.set(w, h, 1);
      bubble.position.y = p.y + 34 + h / 2 + 5;
      // `wanted` is set by paintBubble from the real step text; only the distance fade is ours.
      const mat = bubble.material as THREE.SpriteMaterial;
      mat.opacity = THREE.MathUtils.smoothstep(dist, 180, 420);
      bubble.visible = bubble.userData.wanted === true && mat.opacity > 0.02;
    }
    this.renderer.autoClear = false;
    this.renderer.clearDepth();
    this.renderer.render(this.plateScene, this.camera);
    this.renderer.autoClear = true;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    const el = this.renderer.domElement;
    el.removeEventListener('pointerdown', this.onDown);
    el.removeEventListener('pointermove', this.onMove);
    el.removeEventListener('pointerup', this.onUp);
    el.removeEventListener('pointercancel', this.onUp);
    el.removeEventListener('pointerleave', this.onLeave);
    el.removeEventListener('wheel', this.onWheel);
    el.removeEventListener('contextmenu', this.onContext);
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry !== undefined) mesh.geometry.dispose();
    });
    this.plateScene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry !== undefined) mesh.geometry.dispose();
    });
    this.composer.dispose();
    this.renderer.dispose();
    el.remove();
  }
}
