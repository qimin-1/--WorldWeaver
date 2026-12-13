/**
 * World store.
 *
 * Rules it enforces, same as the previous console:
 *  1. Sequence monotonicity — an older `as_of_sequence` never replaces a newer one.
 *  2. Read-only from the UI — components call commands, then wait for the next projection.
 *  3. Reconnect is visible — a dropped socket sets `connection`, so the shell can say so.
 *
 * The one addition is `ready`: the first projection has landed. The shell renders a loading state
 * until then rather than an empty world that looks like a real one.
 */

import { computed, reactive, readonly } from 'vue';

import {
  ApiFailure,
  api,
  type AgentDetail,
  type AgentRow,
  type AgentDefinitionRow,
  type ApprovalDetail,
  type CapabilityRow,
  type CrashedAgent,
  type CreateScheduleInput,
  type DataInventory,
  type HealthView,
  type LayoutPoint,
  type ModelProfileView,
  type ModelProviderView,
  type RegionCapacity,
  type RegionDrain,
  type RegionTemplate,
  type ScheduleDetail,
  type ScheduleView,
  type SecretView,
  type SessionUser,
  type StopState,
  type SystemMetrics,
  type TaskDetail,
  type TaskRow,
  type WaitingView,
  type WindowMetrics,
  type WorldLayoutResponse,
  type WorldView,
} from './api';
import { newestReply } from './replies';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';
export type Section =
  | 'world'
  | 'agents'
  | 'tasks'
  | 'schedules'
  | 'approvals'
  | 'regions'
  | 'models'
  | 'governance'
  | 'system';

interface State {
  user: SessionUser | null;
  view: WorldView | null;
  connection: ConnectionState;
  lastError: string | null;
  updatedAt: number | null;
  ready: boolean;

  section: Section;
  selectedRegionId: string | null;
  selectedAgentId: string | null;
  selectedTaskId: string | null;
  commandOpen: boolean;

  /* lazily fetched detail, keyed by the id it belongs to */
  agentDetail: AgentDetail | null;
  agentDetailId: string | null;
  /**
   * Recent message text per agent, newest first. Fetched in the background for the agents that
   * have one, because the rooftop work panels show a running log rather than a single status line.
   */
  agentMessages: Record<string, string[]>;
  taskDetail: TaskDetail | null;
  taskDetailId: string | null;
  regionCapacity: RegionCapacity | null;
  regionDrain: RegionDrain | null;
  approvals: ApprovalDetail[];

  /* side rails */
  layout: WorldLayoutResponse | null;
  health: HealthView | null;
  metrics: SystemMetrics | null;
  windowMetrics: WindowMetrics | null;
  stop: StopState | null;
  providers: ModelProviderView[];
  profiles: ModelProfileView[];
  secrets: SecretView[];
  capabilities: CapabilityRow[];
  templates: RegionTemplate[];
  templateCounts: { current: number; retained: number };
  crashed: CrashedAgent[];
  agentRows: AgentRow[];
  definitions: AgentDefinitionRow[];
  taskRows: TaskRow[];
  scheduleRows: ScheduleView[];
  scheduleDetail: ScheduleDetail | null;
  scheduleDetailId: string | null;
  waiting: WaitingView | null;
  inventory: DataInventory | null;

  toast: { id: number; tone: 'ok' | 'bad' | 'info'; text: string } | null;
}

const state = reactive<State>({
  user: null,
  view: null,
  connection: 'connecting',
  lastError: null,
  updatedAt: null,
  ready: false,

  section: 'world',
  selectedRegionId: null,
  selectedAgentId: null,
  selectedTaskId: null,
  commandOpen: false,

  agentDetail: null,
  agentDetailId: null,
  agentMessages: {},
  taskDetail: null,
  taskDetailId: null,
  regionCapacity: null,
  regionDrain: null,
  approvals: [],

  layout: null,
  health: null,
  metrics: null,
  windowMetrics: null,
  stop: null,
  providers: [],
  profiles: [],
  secrets: [],
  capabilities: [],
  templates: [],
  templateCounts: { current: 0, retained: 0 },
  crashed: [],
  agentRows: [],
  definitions: [],
  taskRows: [],
  scheduleRows: [],
  scheduleDetail: null,
  scheduleDetailId: null,
  waiting: null,
  inventory: null,

  toast: null,
});

let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function applyView(view: WorldView): void {
  const current = state.view;
  if (current !== null && view.as_of_sequence < current.as_of_sequence) return;
  state.view = view;
  state.updatedAt = Date.now();
  state.connection = 'live';
  state.lastError = null;
  state.ready = true;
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

  ws.addEventListener('message', (event) => {
    try {
      const payload = JSON.parse(String(event.data)) as { type: string; view?: WorldView };
      if (payload.type === 'projection' && payload.view !== undefined) applyView(payload.view);
    } catch {
      /* a malformed frame is not worth tearing the socket down for */
    }
  });

  ws.addEventListener('close', (event) => {
    socket = null;
    if (event.code === 4401) {
      state.user = null;
      state.view = null;
      state.ready = false;
      state.connection = 'offline';
      state.lastError = '会话已失效';
      return;
    }
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    state.lastError = '实时连接已断开';
  });
}

/** Run a read that must not break the shell; a failure leaves the previous value in place. */
async function soft<T>(run: () => Promise<T>, assign: (value: T) => void): Promise<void> {
  try {
    assign(await run());
  } catch {
    /* the panel that needs it shows its own empty state */
  }
}

function notify(tone: 'ok' | 'bad' | 'info', text: string): void {
  state.toast = { id: Date.now(), tone, text };
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    toastTimer = null;
  }, 4200);
}

function message(err: unknown, fallback: string): string {
  return err instanceof ApiFailure ? err.detail.message : fallback;
}

/** How long the console keeps looking for an agent's reply, and how often. */
const REPLY_WAIT_MS = 180_000;
const REPLY_POLL_MS = 2_000;

/* ------------------------------------------------------------------ derived */

const regions = computed(() => state.view?.world.regions ?? []);
const agents = computed(() => state.view?.world.agents ?? []);
const tasks = computed(() => state.view?.world.tasks ?? []);
const approvals = computed(() => state.view?.world.approvals ?? []);
const links = computed(() => state.view?.world.links ?? []);
const counts = computed(
  () =>
    state.view?.world.counts ?? {
      regions: 0,
      active_agents: 0,
      running_tasks: 0,
      pending_approvals: 0,
      result_unknown: 0,
    },
);

const regionById = computed(() => new Map(regions.value.map((r) => [r.region_id, r])));
const agentById = computed(() => new Map(agents.value.map((a) => [a.agent_instance_id, a])));
const taskById = computed(() => new Map(tasks.value.map((t) => [t.task_id, t])));

const agentsByRegion = computed(() => {
  const map = new Map<string, typeof agents.value>();
  for (const agent of agents.value) {
    if (agent.region_id === null) continue;
    const bucket = map.get(agent.region_id);
    if (bucket === undefined) map.set(agent.region_id, [agent]);
    else bucket.push(agent);
  }
  return map;
});

const templateById = computed(() => new Map(state.templates.map((t) => [t.template_id, t])));

/** A region is "occupied" when it has a person in it, a running task, or a pending approval. */
const occupiedRegions = computed(
  () =>
    regions.value.filter(
      (r) =>
        r.worker_count > 0 ||
        r.observer_count > 0 ||
        r.running_tasks > 0 ||
        r.pending_approvals > 0 ||
        (agentsByRegion.value.get(r.region_id)?.length ?? 0) > 0,
    ).length,
);

/* ------------------------------------------------------------------ actions */

export const store = {
  state: readonly(state),
  regions,
  agents,
  tasks,
  approvals,
  links,
  counts,
  regionById,
  agentById,
  taskById,
  agentsByRegion,
  templateById,
  occupiedRegions,

  notify,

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
      state.connection = 'offline';
      return false;
    }

    try {
      applyView(await api.projection());
    } catch (err) {
      state.lastError = message(err, '投影暂不可用');
    }

    connectSocket();
    void this.loadShell();
    void this.loadAgentMessages();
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
    state.ready = false;
    socket?.close();
    socket = null;
  },

  async refresh(): Promise<void> {
    try {
      applyView(await api.projection());
    } catch (err) {
      state.lastError = message(err, '刷新失败');
    }
  },

  /** Everything the rails and the status bar need. Each one is independent; one failure is not fatal. */
  async loadShell(): Promise<void> {
    await Promise.all([
      soft(
        () => api.health(),
        (v) => (state.health = v),
      ),
      soft(
        () => api.systemMetrics(),
        (v) => (state.metrics = v.metrics),
      ),
      soft(
        () => api.worldLayout(),
        (v) => (state.layout = v),
      ),
      soft(
        () => api.control(),
        (v) => (state.stop = v.stop),
      ),
      soft(
        () => api.regionTemplates(),
        (v) => {
          state.templates = v.templates;
          state.templateCounts = {
            current: v.current_template_count,
            retained: v.retained_template_count,
          };
        },
      ),
      soft(
        () => api.crashedAgents(),
        (v) => (state.crashed = v.crashed),
      ),
      soft(
        () => api.capabilities(),
        (v) => (state.capabilities = v.capabilities),
      ),
      soft(
        () => api.agents(),
        (v) => (state.agentRows = v.agents),
      ),
      soft(
        () => api.agentDefinitions(),
        (v) => (state.definitions = v.definitions),
      ),
      soft(
        () => api.tasks(30),
        (v) => (state.taskRows = v.tasks),
      ),
      soft(
        () => api.approvals(),
        (v) => (state.approvals = v.approvals),
      ),
    ]);
  },

  async loadSection(section: Section): Promise<void> {
    if (section === 'models') {
      await Promise.all([
        soft(
          () => api.modelProviders(),
          (v) => (state.providers = v.providers),
        ),
        soft(
          () => api.modelProfiles(),
          (v) => (state.profiles = v.profiles),
        ),
        soft(
          () => api.vaultSecrets(),
          (v) => (state.secrets = v.secrets),
        ),
      ]);
    } else if (section === 'schedules') {
      await soft(
        () => api.schedules(),
        (v) => (state.scheduleRows = v.schedules),
      );
      if (state.scheduleDetailId !== null) await this.selectSchedule(state.scheduleDetailId);
    } else if (section === 'tasks') {
      await soft(
        () => api.waiting(),
        (v) => (state.waiting = v),
      );
    } else if (section === 'governance') {
      await Promise.all([
        soft(
          () => api.windowMetrics(7),
          (v) => (state.windowMetrics = v),
        ),
        soft(
          () => api.dataInventory(),
          (v) => (state.inventory = v.inventory),
        ),
        soft(
          () => api.alerts(),
          () => undefined,
        ),
      ]);
    } else if (section === 'system') {
      await Promise.all([
        soft(
          () => api.health(),
          (v) => (state.health = v),
        ),
        soft(
          () => api.systemMetrics(),
          (v) => (state.metrics = v.metrics),
        ),
        soft(
          () => api.control(),
          (v) => (state.stop = v.stop),
        ),
        soft(
          () => api.capabilities(),
          (v) => (state.capabilities = v.capabilities),
        ),
      ]);
    }
  },

  go(section: Section): void {
    state.section = section;
    state.selectedRegionId = null;
    state.selectedAgentId = null;
    state.selectedTaskId = null;
    if (section !== 'schedules') {
      state.scheduleDetail = null;
      state.scheduleDetailId = null;
    }
    void this.loadSection(section);
  },

  openCommand(): void {
    state.commandOpen = true;
  },

  closeCommand(): void {
    state.commandOpen = false;
  },

  async selectRegion(regionId: string | null): Promise<void> {
    state.selectedRegionId = regionId;
    state.selectedAgentId = null;
    state.selectedTaskId = null;
    state.agentDetail = null;
    state.agentDetailId = null;
    state.taskDetail = null;
    state.taskDetailId = null;
    if (regionId === null) {
      state.regionCapacity = null;
      state.regionDrain = null;
      return;
    }
    await Promise.all([
      soft(
        () => api.regionCapacity(regionId),
        (v) => (state.regionCapacity = v),
      ),
      soft(
        () => api.regionDrain(regionId),
        (v) => (state.regionDrain = v.drain),
      ),
    ]);
  },

  /**
   * Fetch the recent message text for every agent that is doing something, so the rooftop panels
   * have a real log to scroll. Runs in the background and never blocks the board: a failure just
   * leaves the panels showing the step text the projection already carries.
   */
  async loadAgentMessages(): Promise<void> {
    const active = agents.value.filter(
      (a) => a.activity !== 'sleeping' && a.activity !== 'offline',
    );
    const results = await Promise.all(
      active.map(async (a) => {
        try {
          const detail = await api.agent(a.agent_instance_id);
          const lines = (detail.messages ?? [])
            .map((m) => m.body?.text ?? '')
            .filter((t) => t.length > 0)
            .slice(0, 8);
          return [a.agent_instance_id, lines] as const;
        } catch {
          return [a.agent_instance_id, [] as string[]] as const;
        }
      }),
    );
    const next: Record<string, string[]> = {};
    for (const [id, lines] of results) next[id] = lines;
    state.agentMessages = next;
  },

  async selectAgent(agentId: string | null): Promise<void> {
    state.selectedAgentId = agentId;
    state.selectedRegionId = null;
    state.selectedTaskId = null;
    state.taskDetail = null;
    state.taskDetailId = null;
    if (agentId === null) {
      state.agentDetail = null;
      state.agentDetailId = null;
      return;
    }
    await soft(
      () => api.agent(agentId),
      (v) => {
        state.agentDetail = v;
        state.agentDetailId = agentId;
      },
    );
  },

  async selectTask(taskId: string | null): Promise<void> {
    state.selectedTaskId = taskId;
    state.selectedRegionId = null;
    state.selectedAgentId = null;
    state.agentDetail = null;
    state.agentDetailId = null;
    if (taskId === null) {
      state.taskDetail = null;
      state.taskDetailId = null;
      return;
    }
    await soft(
      () => api.task(taskId),
      (v) => {
        state.taskDetail = v;
        state.taskDetailId = taskId;
      },
    );
  },

  closeSelection(): void {
    state.selectedRegionId = null;
    state.selectedAgentId = null;
    state.selectedTaskId = null;
  },

  /* ---------------------------------------------------------------- schedules */

  async selectSchedule(scheduleId: string | null): Promise<void> {
    state.scheduleDetailId = scheduleId;
    if (scheduleId === null) {
      state.scheduleDetail = null;
      return;
    }
    await soft(
      () => api.schedule(scheduleId),
      (v) => {
        state.scheduleDetail = v;
        state.scheduleDetailId = scheduleId;
      },
    );
  },

  async createSchedule(input: CreateScheduleInput): Promise<boolean> {
    try {
      const result = await api.createSchedule(input);
      notify('ok', `定时「${result.schedule.title}」已创建`);
      await this.loadSection('schedules');
      await this.selectSchedule(result.schedule.schedule_id);
      return true;
    } catch (err) {
      notify('bad', message(err, '创建失败'));
      return false;
    }
  },

  async pauseSchedule(id: string, reason: string): Promise<void> {
    try {
      await api.pauseSchedule(id, reason);
      notify('ok', '已暂停');
      await this.loadSection('schedules');
    } catch (err) {
      notify('bad', message(err, '暂停失败'));
    }
  },

  async resumeSchedule(id: string): Promise<void> {
    try {
      await api.resumeSchedule(id);
      notify('ok', '已恢复');
      await this.loadSection('schedules');
    } catch (err) {
      notify('bad', message(err, '恢复失败'));
    }
  },

  async sendMessage(agentId: string, text: string): Promise<void> {
    try {
      // The newest reply before sending, so the one that follows can be told apart from history.
      let lastReplyId: string | undefined;
      try {
        const before = await api.agent(agentId);
        lastReplyId = newestReply(before.messages)?.id;
      } catch {
        /* nothing to compare against; the first reply seen counts as the answer */
      }

      const result = await api.sendMessage(agentId, text);
      if (result.model_error !== undefined) {
        notify('bad', result.model_error.message);
      } else if (result.reply !== undefined) {
        notify('ok', `${result.reply.provider_slug} / ${result.reply.model} 已回复`);
      } else {
        notify('info', '消息已入队');
      }
      await this.selectAgent(agentId);
      if (result.status === 'accepted') {
        void this.awaitReply(agentId, lastReplyId);
      }
    } catch (err) {
      notify('bad', message(err, '发送失败'));
    }
  },

  /**
   * With the agent runtime on, the agent answers in its own time: the reply is its next
   * assistant message. Until it arrives the panel is kept current, so the agent's status and
   * step are seen changing.
   */
  async awaitReply(agentId: string, lastReplyId: string | undefined): Promise<void> {
    const deadline = Date.now() + REPLY_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, REPLY_POLL_MS));
      // The user moved to another panel: nothing to keep updating here.
      if (state.selectedAgentId !== agentId) return;
      try {
        const detail = await api.agent(agentId);
        if (state.selectedAgentId !== agentId) return;
        state.agentDetail = detail;
        state.agentDetailId = agentId;
        const reply = newestReply(detail.messages);
        if (reply === undefined || reply.id === lastReplyId) continue;
        const by = reply.body;
        if (by.provider_slug !== undefined && by.model !== undefined) {
          notify('ok', `${by.provider_slug} / ${by.model} 已回复`);
        }
        return;
      } catch {
        // A failed poll is not a lost reply; try again until the deadline.
      }
    }
  },

  async pauseAgent(id: string): Promise<void> {
    try {
      await api.pauseAgent(id);
      notify('ok', '智能体已暂停');
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '暂停失败'));
    }
  },

  async resumeAgent(id: string): Promise<void> {
    try {
      await api.resumeAgent(id);
      notify('ok', '智能体已恢复');
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '恢复失败'));
    }
  },

  async cancelTask(id: string, reason: string): Promise<void> {
    try {
      await api.cancelTask(id, reason);
      notify('ok', '已请求取消');
      await this.selectTask(id);
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '取消失败'));
    }
  },

  /**
   * Put a stopped task back in the queue.
   *
   * The server decides which of the two things happens: an in-flight attempt that failed
   * transiently moves to `retry_wait` and keeps its history, while a blocked or terminal task
   * yields a new task built from the same spec. The old row is never rewritten, so on a rerun the
   * detail panel stays on the task the operator was looking at and the new one shows up in the
   * list. `result_unknown` is refused by both: an external side effect may already have happened,
   * and reconciliation is the only legal next step (§6.5).
   */
  async retryTask(id: string, reason: string): Promise<void> {
    try {
      const outcome = await api.retryTask(id, reason);
      notify('ok', outcome.rerun_task_id === null ? '已重新排队' : '已新建重跑任务');
      await this.selectTask(id);
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '重试失败'));
    }
  },

  async decide(id: string, decision: 'approve' | 'reject', proposalHash: string): Promise<void> {
    try {
      await api.decide(id, decision, proposalHash);
      notify('ok', decision === 'approve' ? '已批准' : '已拒绝');
      await soft(
        () => api.approvals(),
        (v) => (state.approvals = v.approvals),
      );
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '提交决定失败'));
    }
  },

  async stopWorld(reason: string): Promise<void> {
    try {
      await api.stop(reason);
      notify('ok', '全局停止已生效');
      await soft(
        () => api.control(),
        (v) => (state.stop = v.stop),
      );
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '全局停止失败'));
    }
  },

  async resumeWorld(reason: string): Promise<void> {
    try {
      await api.resume(reason);
      notify('ok', '已恢复运行');
      await soft(
        () => api.control(),
        (v) => (state.stop = v.stop),
      );
      await this.refresh();
    } catch (err) {
      notify('bad', message(err, '恢复失败'));
    }
  },

  async connectProvider(input: {
    slug: string;
    displayName: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    maxSensitivity: string;
  }): Promise<boolean> {
    try {
      const result = await api.connectModelProvider(input);
      notify(
        'ok',
        `已接入 ${result.provider.display_name}，默认模型 ${result.profile.primary.model}`,
      );
      await this.loadSection('models');
      return true;
    } catch (err) {
      notify('bad', message(err, '接入失败'));
      return false;
    }
  },

  async testProvider(slug: string): Promise<void> {
    try {
      const result = await api.testModelProvider(slug);
      notify(result.health.state === 'healthy' ? 'ok' : 'bad', `${slug}：${result.health.state}`);
      await this.loadSection('models');
    } catch (err) {
      notify('bad', message(err, '探测失败'));
    }
  },

  async disableProvider(slug: string): Promise<void> {
    try {
      await api.disableModelProvider(slug);
      notify('ok', `${slug} 已停用`);
      await this.loadSection('models');
    } catch (err) {
      notify('bad', message(err, '停用失败'));
    }
  },

  /**
   * Point a routing profile at another model the same provider serves.
   *
   * The provider records every model it fronts, but a profile has one primary route; this is the
   * only way to move that route, and the server refuses a model the provider does not declare.
   */
  async switchProfileModel(
    profileSlug: string,
    providerSlug: string,
    model: string,
  ): Promise<void> {
    try {
      await api.switchProfileModel(profileSlug, providerSlug, model);
      notify('ok', `${profileSlug} → ${model}`);
      await this.loadSection('models');
    } catch (err) {
      notify('bad', message(err, '切换模型失败'));
    }
  },

  async saveLayout(
    regions: LayoutPoint[],
    viewport: { zoom: number; center_x: number; center_y: number },
  ): Promise<void> {
    const expected = state.layout?.layout_version ?? 0;
    try {
      const result = await api.saveWorldLayout({ regions, viewport, expected_version: expected });
      state.layout = {
        layout: result.layout,
        layout_version: result.layout.layout_version,
        source: 'saved',
      };
      notify('ok', `布局已保存（v${result.layout.layout_version}）`);
    } catch (err) {
      notify('bad', message(err, '布局保存失败'));
    }
  },
};
