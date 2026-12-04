/**
 * World store (WH-SPEC-001 §24.2, §24.3).
 *
 * Holds the last projection and keeps it current over the WebSocket. Three rules the store enforces:
 *
 *  1. **Sequence monotonicity.** An incoming view with an older `as_of_sequence` is ignored, and a
 *     gap is not "filled in" locally — the client asks for a fresh snapshot. State that skips
 *     forward is how a UI ends up showing a world that never existed.
 *  2. **The store is read-only from the UI's perspective.** Components never write projection fields;
 *     they only call API commands and wait for the next projection. That keeps the backend the sole
 *     source of truth (§37.8).
 *  3. **Reconnect is visible.** A dropped socket sets `connection`, so the UI can say "disconnected,
 *     data may be stale" instead of quietly showing old numbers.
 */

import { reactive, readonly } from 'vue';

import {
  ApiFailure,
  api,
  type SessionUser,
  type SimulationPrepared,
  type SimulationResult,
  type WorldView,
} from './api.js';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

interface State {
  user: SessionUser | null;
  view: WorldView | null;
  connection: ConnectionState;
  lastError: string | null;
  /** Local clock at the last successful update, for the freshness line. */
  updatedAt: number | null;
  selectedRegionId: string | null;
  selectedAgentId: string | null;
  selectedTaskId: string | null;
  showApprovals: boolean;
  showSafety: boolean;
  showWork: boolean;
  showCreator: boolean;
  showDevices: boolean;
  showConnections: boolean;
  listMode: boolean;
  reduceMotion: boolean;
  /**
   * The risk lab's working state. It lives here rather than in the component because approving a
   * proposal requires switching to the approvals panel, which unmounts the lab — and the lab is
   * the only holder of the parameters the approval is bound to.
   */
  lab: {
    prepared: SimulationPrepared | null;
    parameters: Record<string, unknown> | null;
    preview: Record<string, unknown> | null;
    result: SimulationResult | null;
    reconcileNote: string | null;
  };
}

const state = reactive<State>({
  user: null,
  view: null,
  connection: 'connecting',
  lastError: null,
  updatedAt: null,
  selectedRegionId: null,
  selectedAgentId: null,
  selectedTaskId: null,
  showApprovals: false,
  showSafety: false,
  showWork: false,
  showCreator: false,
  showDevices: false,
  showConnections: false,
  lab: { prepared: null, parameters: null, preview: null, result: null, reconcileNote: null },
  listMode: false,
  reduceMotion:
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
});

let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;

type Panel = 'approvals' | 'safety' | 'work' | 'creator' | 'devices' | 'connections';

/**
 * Selection and panel state are mutually exclusive.
 *
 * Two small helpers instead of seventeen assignments in every handler: adding a panel used to mean
 * touching every other handler, which is exactly how a "close the others" bug appears.
 */
function clearSelection(keep: 'region' | 'agent' | 'task' | null): void {
  if (keep !== 'region') state.selectedRegionId = null;
  if (keep !== 'agent') state.selectedAgentId = null;
  if (keep !== 'task') state.selectedTaskId = null;
}

function hidePanels(keep: Panel | null): void {
  if (keep !== 'approvals') state.showApprovals = false;
  if (keep !== 'safety') state.showSafety = false;
  if (keep !== 'work') state.showWork = false;
  if (keep !== 'creator') state.showCreator = false;
  if (keep !== 'devices') state.showDevices = false;
  if (keep !== 'connections') state.showConnections = false;
}

/** Apply a projection, refusing anything older than what we already have. */
function applyView(view: WorldView): void {
  const current = state.view;
  if (current !== null && view.as_of_sequence < current.as_of_sequence) {
    return; // stale snapshot from a slow connection
  }
  state.view = view;
  state.updatedAt = Date.now();
  state.connection = 'live';
  state.lastError = null;
  // Only a socket that actually delivers data counts as healthy; resetting the backoff on `open`
  // would turn an accept-then-close server into a one-second reconnect loop.
  reconnectDelay = 1000;
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  state.connection = 'reconnecting';
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
    connectSocket();
  }, reconnectDelay);
}

function connectSocket(): void {
  if (typeof window === 'undefined') return;
  if (socket !== null) {
    socket.close();
    socket = null;
  }

  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${scheme}://${window.location.host}/ws`);
  socket = ws;

  // `live` is declared only when a projection arrives (applyView), not when the socket opens: an
  // accepted-but-silent socket is not a working feed.
  ws.addEventListener('message', (event) => {
    try {
      const payload = JSON.parse(String(event.data)) as { type: string; view?: WorldView };
      if (payload.type === 'projection' && payload.view !== undefined) {
        applyView(payload.view);
      }
    } catch {
      // A malformed frame is not worth tearing the socket down for; the next one will be fine.
    }
  });

  ws.addEventListener('close', (event) => {
    socket = null;
    if (event.code === 4401) {
      // The session was revoked or expired. Retrying cannot help: drop the local identity so the
      // UI shows the sign-in form instead of hammering the socket every second.
      state.user = null;
      state.view = null;
      state.connection = 'offline';
      state.lastError = '已退出登录';
      return;
    }
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    state.lastError = '连接已断开';
  });
}

export const worldStore = {
  state: readonly(state),

  async bootstrap(): Promise<boolean> {
    try {
      const me = await api.me();
      state.user = me.user;
    } catch {
      state.user = null;
      state.connection = 'offline';
      return false;
    }

    if (state.user === null) {
      // Not signed in yet: nothing to project, and no socket to open.
      state.connection = 'offline';
      return false;
    }

    try {
      applyView(await api.projection());
    } catch (err) {
      state.lastError = err instanceof ApiFailure ? err.detail.message : '投影暂不可用';
    }

    connectSocket();
    return true;
  },

  async login(username: string, password: string): Promise<void> {
    const result = await api.login(username, password);
    state.user = result.user;
    await this.bootstrap();
  },

  async logout(): Promise<void> {
    await api.logout();
    state.user = null;
    state.view = null;
    socket?.close();
    socket = null;
  },

  async refresh(): Promise<void> {
    try {
      applyView(await api.projection());
    } catch (err) {
      state.lastError = err instanceof ApiFailure ? err.detail.message : '刷新失败';
    }
  },

  selectRegion(regionId: string | null): void {
    state.selectedRegionId = regionId;
    if (regionId !== null) {
      // One selection at a time: the panel shows exactly what was last clicked.
      clearSelection('region');
      hidePanels(null);
    }
  },

  selectAgent(agentId: string | null): void {
    state.selectedAgentId = agentId;
    if (agentId !== null) {
      clearSelection('agent');
      hidePanels(null);
    }
  },

  selectTask(taskId: string | null): void {
    state.selectedTaskId = taskId;
    if (taskId !== null) {
      clearSelection('task');
      hidePanels(null);
    }
  },

  toggleApprovals(): void {
    state.showApprovals = !state.showApprovals;
    if (state.showApprovals) {
      clearSelection(null);
      hidePanels('approvals');
    }
  },

  toggleSafety(): void {
    state.showSafety = !state.showSafety;
    if (state.showSafety) {
      clearSelection(null);
      hidePanels('safety');
    }
  },

  toggleWork(): void {
    state.showWork = !state.showWork;
    if (state.showWork) {
      clearSelection(null);
      hidePanels('work');
    }
  },

  toggleCreator(): void {
    state.showCreator = !state.showCreator;
    if (state.showCreator) {
      clearSelection(null);
      hidePanels('creator');
    }
  },

  toggleDevices(): void {
    state.showDevices = !state.showDevices;
    if (state.showDevices) {
      clearSelection(null);
      hidePanels('devices');
    }
  },

  toggleConnections(): void {
    state.showConnections = !state.showConnections;
    if (state.showConnections) {
      clearSelection(null);
      hidePanels('connections');
    }
  },

  toggleListMode(): void {
    state.listMode = !state.listMode;
  },

  /** Close every selection and panel in one action (the prototype inspector's close button). */
  closePanels(): void {
    clearSelection(null);
    hidePanels(null);
  },

  /** Record a freshly prepared proposal: the hash and the parameters it is bound to. */
  setLabPrepared(input: {
    prepared: SimulationPrepared;
    parameters: Record<string, unknown>;
    preview: Record<string, unknown>;
  }): void {
    state.lab = {
      prepared: input.prepared,
      parameters: input.parameters,
      preview: input.preview,
      result: null,
      reconcileNote: null,
    };
  },

  setLabResult(result: SimulationResult): void {
    state.lab.result = result;
  },

  setLabReconcile(note: string): void {
    state.lab.reconcileNote = note;
  },

  resetLab(): void {
    state.lab = {
      prepared: null,
      parameters: null,
      preview: null,
      result: null,
      reconcileNote: null,
    };
  },

  /** Switch to the list without toggling, for the case where the canvas cannot start. */
  showList(): void {
    state.listMode = true;
  },

  toggleMotion(): void {
    state.reduceMotion = !state.reduceMotion;
  },
};
