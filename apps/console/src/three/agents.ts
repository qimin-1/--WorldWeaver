/**
 * Agents as characters.
 *
 * Each agent is a small figure with a face: two eyes that track, blink and jitter according to the
 * real activity the server reports. Nothing here is random decoration — a reasoning agent's eyes
 * sweep, an agent waiting on an approval stares ahead and pulses, a stalled agent's eyes stop
 * moving and dim. When the projection says an agent changed region, the figure walks there along
 * a path instead of teleporting.
 */
import * as THREE from 'three';

import { rng } from './textures';

export interface AgentState {
  id: string;
  name: string;
  activity: string;
  stalled: boolean;
  /** District id, or null when the agent has not entered a region. */
  districtId: string | null;
  /** Seconds since the last progress report, from the server. */
  staleSeconds: number | null;
  /** Current step text, shown as a thought bubble. */
  step: string | null;
}

export interface AgentVisual {
  root: THREE.Group;
  body: THREE.Mesh;
  head: THREE.Mesh;
  eyeL: THREE.Mesh;
  eyeR: THREE.Mesh;
  ring: THREE.Mesh;
  bubble: THREE.Sprite;
  bubbleCanvas: HTMLCanvasElement;
  bubbleTexture: THREE.CanvasTexture;
  /** Current and destination positions; the figure walks between them. */
  from: THREE.Vector3;
  to: THREE.Vector3;
  travel: number;
  lastActivity: string;
  lastStep: string | null;
  lastStalled: boolean;
  phase: number;
}

const BODY_COLORS: Record<string, number> = {
  reasoning: 0x52d6c0,
  executing: 0x52d6c0,
  waiting_approval: 0xf0b454,
  waiting_tool: 0xf0b454,
  failed: 0xf2718b,
  blocked: 0xf2718b,
  result_unknown: 0xf2718b,
  queued: 0x6aa9f5,
  verifying: 0x6aa9f5,
};

function activityColor(activity: string): number {
  return BODY_COLORS[activity] ?? 0x8a95a5;
}

/** A rounded body with a head, two eyes, a ground ring and a thought bubble. */
export function buildAgent(state: AgentState, r: () => number): AgentVisual {
  const root = new THREE.Group();
  const color = activityColor(state.activity);

  // body: a capsule standing on the plot
  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(7, 12, 8, 16),
    new THREE.MeshStandardMaterial({
      color,
      roughness: 0.42,
      metalness: 0.15,
      emissive: new THREE.Color(color),
      emissiveIntensity: 0.25,
    }),
  );
  body.position.y = 13;
  body.castShadow = true;
  root.add(body);

  // head: slightly larger than a real head would be, so the face reads at board scale
  const head = new THREE.Mesh(
    new THREE.SphereGeometry(7.2, 24, 18),
    new THREE.MeshStandardMaterial({ color: 0xf4efe6, roughness: 0.55, metalness: 0.05 }),
  );
  head.position.y = 27;
  head.castShadow = true;
  root.add(head);

  const eyeGeo = new THREE.SphereGeometry(1.5, 12, 12);
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0x161b22 });
  const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
  const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
  eyeL.position.set(-2.6, 28.2, 6.3);
  eyeR.position.set(2.6, 28.2, 6.3);
  root.add(eyeL, eyeR);

  // ground ring: status colour, and it pulses when the agent is working
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(11, 14.5, 32),
    new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      fog: false,
    }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 1.2;
  root.add(ring);

  // thought bubble: a canvas sprite the caller repaints when the step text changes. It is kept
  // small and is drawn after post-processing, so bloom cannot wash the text out.
  const bubbleCanvas = document.createElement('canvas');
  bubbleCanvas.width = 512;
  bubbleCanvas.height = 160;
  const bubbleTexture = new THREE.CanvasTexture(bubbleCanvas);
  bubbleTexture.colorSpace = THREE.SRGBColorSpace;
  const bubble = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: bubbleTexture,
      transparent: true,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    }),
  );
  bubble.scale.set(86, 27, 1);
  bubble.position.set(0, 50, 0);
  bubble.visible = false;
  bubble.userData.isBubble = true;
  root.add(bubble);

  return {
    root,
    body,
    head,
    eyeL,
    eyeR,
    ring,
    bubble,
    bubbleCanvas,
    bubbleTexture,
    from: new THREE.Vector3(),
    to: new THREE.Vector3(),
    travel: 1,
    lastActivity: state.activity,
    lastStep: state.step,
    lastStalled: state.stalled,
    phase: r() * Math.PI * 2,
  };
}

/** Repaint an agent's thought bubble. Called only when the step text actually changes. */
export function paintBubble(v: AgentVisual, state: AgentState): void {
  const g = v.bubbleCanvas.getContext('2d');
  if (g === null) return;
  const { width: w, height: h } = v.bubbleCanvas;
  g.clearRect(0, 0, w, h);
  const text = state.step;
  if (text === null || text.length === 0 || state.activity === 'sleeping') {
    v.bubble.visible = false;
    v.bubble.userData.wanted = false;
    return;
  }
  v.bubble.visible = true;
  v.bubble.userData.wanted = true;

  const color = `#${activityColor(state.activity).toString(16).padStart(6, '0')}`;
  const r = 26;
  g.beginPath();
  g.moveTo(r, 8);
  g.arcTo(w - 8, 8, w - 8, h - 34, r);
  g.arcTo(w - 8, h - 34, 8, h - 34, r);
  g.arcTo(8, h - 34, 8, 8, r);
  g.arcTo(8, 8, w - 8, 8, r);
  g.closePath();
  g.fillStyle = 'rgba(255,255,255,0.95)';
  g.fill();
  g.strokeStyle = color;
  g.lineWidth = 5;
  g.stroke();
  // tail
  g.beginPath();
  g.moveTo(w * 0.42, h - 34);
  g.lineTo(w * 0.5, h - 6);
  g.lineTo(w * 0.58, h - 34);
  g.closePath();
  g.fillStyle = 'rgba(255,255,255,0.95)';
  g.fill();
  g.strokeStyle = color;
  g.stroke();

  g.fillStyle = '#1b2129';
  g.font = '600 34px "HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
  g.textBaseline = 'middle';
  g.fillText(text, 28, (h - 26) / 2, w - 56);
  v.bubbleTexture.needsUpdate = true;
}

/**
 * Per-frame behaviour.
 *
 * The eyes are the honest part: their motion is a function of what the server says the agent is
 * doing. A reasoning agent's eyes sweep across a small arc (it is thinking), a waiting agent's
 * eyes hold still and its ring pulses (it is blocked on someone), a stalled agent's eyes stop and
 * its body sags (it has not reported in). Nothing is random noise.
 */
export function animateAgent(v: AgentVisual, state: AgentState, time: number, dt: number): void {
  const working = state.activity === 'reasoning' || state.activity === 'executing';
  const waiting = state.activity === 'waiting_approval' || state.activity === 'waiting_tool';
  const asleep = state.activity === 'sleeping' || state.activity === 'idle';

  // walking between districts
  if (v.travel < 1) {
    v.travel = Math.min(1, v.travel + dt * 0.55);
    v.root.position.lerpVectors(v.from, v.to, easeInOut(v.travel));
    // bob while walking
    v.body.position.y = 13 + Math.abs(Math.sin(v.travel * Math.PI * 8)) * 3;
    v.head.position.y = 27 + Math.abs(Math.sin(v.travel * Math.PI * 8)) * 3;
    v.eyeL.position.y = 28.2 + Math.abs(Math.sin(v.travel * Math.PI * 8)) * 3;
    v.eyeR.position.y = 28.2 + Math.abs(Math.sin(v.travel * Math.PI * 8)) * 3;
  } else {
    // idle breathing; a stalled agent does not breathe
    const breath = state.stalled ? 0 : Math.sin(time * 1.6 + v.phase) * 0.5;
    v.body.position.y = 13 + breath;
    v.head.position.y = 27 + breath;
  }

  // eyes: sweep when working, still when waiting or stalled
  let lookX = 0;
  let lookY = 0;
  if (working) {
    lookX = Math.sin(time * 2.3 + v.phase) * 1.5;
    lookY = Math.sin(time * 3.1 + v.phase * 2) * 0.6;
  } else if (waiting) {
    lookX = 0;
    lookY = -0.4;
  } else if (state.stalled) {
    lookX = 0;
    lookY = -1.2;
  }
  // blink: a short squash every few seconds, staggered per agent
  const blinkPhase = (time * 0.37 + v.phase) % 1;
  const blink = blinkPhase > 0.96 ? 0.15 : 1;
  v.eyeL.position.x = -2.6 + lookX;
  v.eyeR.position.x = 2.6 + lookX;
  v.eyeL.position.y = 28.2 + lookY;
  v.eyeR.position.y = 28.2 + lookY;
  v.eyeL.scale.set(1, blink, 1);
  v.eyeR.scale.set(1, blink, 1);

  // ring: pulses while working or waiting, steady otherwise
  const pulse = working || waiting ? 1 + Math.sin(time * 3.2 + v.phase) * 0.1 : 1;
  v.ring.scale.setScalar(pulse);
  (v.ring.material as THREE.MeshBasicMaterial).color.setHex(
    state.stalled ? 0xf0b454 : activityColor(state.activity),
  );

  // head tilt follows the gaze a little
  v.head.rotation.z = working ? lookX * 0.06 : 0;
  v.head.rotation.x = state.stalled ? 0.35 : 0;

  // colour follows the activity
  const color = activityColor(state.activity);
  const mat = v.body.material as THREE.MeshStandardMaterial;
  mat.color.setHex(color);
  mat.emissive.setHex(color);
  mat.emissiveIntensity = asleep ? 0.08 : state.stalled ? 0.12 : 0.3;
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

/** Start a walk to a new position, remembering where the figure came from. */
export function walkTo(v: AgentVisual, target: THREE.Vector3): void {
  if (v.travel < 1) {
    // already walking: retarget from wherever it is now
    v.from.copy(v.root.position);
  } else {
    v.from.copy(v.root.position);
  }
  v.to.copy(target);
  v.travel = 0;
}

export { rng };
