/**
 * API client for the World Harness control plane.
 *
 * Shapes here were read off real responses from the running production instance (2026-12-04), not
 * inferred from the specification: several list endpoints use different key names than their
 * projection counterparts (`id` vs `task_id`, `status` vs `activity`).
 */

export interface ApiError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retry_after_ms?: number;
}

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly detail: ApiError,
  ) {
    super(detail.message);
    this.name = 'ApiFailure';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const options: RequestInit = { credentials: 'same-origin', ...(init ?? {}) };
  if (init?.body !== undefined && options.headers === undefined) {
    options.headers = { 'content-type': 'application/json' };
  }

  const response = await fetch(path, options);
  if (response.status === 204) return undefined as T;

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiFailure(response.status, {
      code: 'INTERNAL',
      message: '服务返回了无法解析的响应',
      retryable: false,
    });
  }

  if (!response.ok) {
    const envelope = body as { error?: Partial<ApiError> };
    throw new ApiFailure(response.status, {
      code: envelope.error?.code ?? 'INTERNAL',
      message: envelope.error?.message ?? `请求失败（${response.status}）`,
      retryable: envelope.error?.retryable ?? false,
      ...(envelope.error?.retry_after_ms === undefined
        ? {}
        : { retry_after_ms: envelope.error.retry_after_ms }),
    });
  }

  return body as T;
}

/* ------------------------------------------------------------------ projection */

export type AgentActivity =
  | 'sleeping'
  | 'queued'
  | 'reasoning'
  | 'waiting_tool'
  | 'executing'
  | 'waiting_approval'
  | 'verifying'
  | 'blocked'
  | 'failed'
  | 'offline'
  | 'paused'
  | 'result_unknown'
  | 'idle';

export interface RegionView {
  region_id: string;
  slug: string;
  display_name: string;
  kind: string;
  state: string;
  health: string;
  worker_count: number;
  observer_count: number;
  running_tasks: number;
  pending_approvals: number;
}

export interface AgentView {
  agent_instance_id: string;
  definition_id: string;
  display_name: string;
  role: string;
  region_id: string | null;
  activity: AgentActivity;
  task_id: string | null;
  task_title: string | null;
  current_step: string | null;
  last_progress_at: string | null;
  possibly_stalled: boolean;
  spent_minor: number;
}

export interface TaskView {
  task_id: string;
  title: string;
  status: string;
  priority: number;
  region_id: string | null;
  agent_instance_id: string | null;
  created_at: string;
  queued_at: string | null;
  started_at: string | null;
}

export interface ApprovalView {
  approval_id: string;
  task_id: string;
  capability: string;
  risk: string;
  preview: Record<string, unknown>;
  expires_at: string;
  status: string;
}

export interface ApprovalDetail extends ApprovalView {
  proposal_hash: string;
}

export interface WorldView {
  projection_version: 1;
  as_of_sequence: number;
  generated_at: string;
  viewer_principal: string;
  permissions: {
    can_view_sensitive_details: boolean;
    can_open_approval: boolean;
    is_stopped: boolean;
  };
  world: {
    regions: RegionView[];
    agents: AgentView[];
    tasks: TaskView[];
    approvals: ApprovalView[];
    links: { from_region_id: string; to_region_id: string; kind: string }[];
    counts: {
      regions: number;
      active_agents: number;
      running_tasks: number;
      pending_approvals: number;
      result_unknown: number;
    };
  };
}

export interface SessionUser {
  id: string;
  username: string;
  display_name?: string;
  role: string;
}

/* ------------------------------------------------------------------ detail views */

export interface AgentDetail {
  agent: {
    id: string;
    display_name: string;
    role: string;
    status: string;
    current_task_id: string | null;
    current_step: string | null;
    last_heartbeat_at: string | null;
    last_progress_at: string | null;
  };
  messages: {
    id: string;
    kind: string;
    body: { text?: string; from?: string; provider_slug?: string; model?: string };
    claimed_at: string | null;
    created_at: string;
  }[];
}

export interface AgentRow {
  id: string;
  definition_id: string;
  display_name: string;
  role: string;
  status: string;
  current_task_id: string | null;
  current_region_id: string | null;
  current_step: string | null;
  last_progress_at: string | null;
}

export interface AgentDefinitionRow {
  id: string;
  slug: string;
  display_name: string;
  role: string;
  status: string;
  current_version: number;
}

export interface CrashedAgent {
  id: string;
  status: string;
  lastHeartbeatAt: string | null;
  currentStep: string | null;
  staleForSeconds: number;
}

export interface TaskDetail {
  task: {
    id: string;
    title: string;
    goal: string;
    status: string;
    priority: number;
    created_at: string;
    started_at: string | null;
    finished_at: string | null;
    spent_model_minor: number;
    budget: Record<string, unknown>;
  };
  attempts: {
    id: string;
    attempt_no: number;
    status: string;
    superseded: boolean;
    started_at: string | null;
    finished_at: string | null;
    error_code: string | null;
  }[];
  timeline: {
    event_id: string;
    type: string;
    occurred_at: string;
    sequence: number;
    data: Record<string, unknown>;
  }[];
}

export interface TaskRow {
  id: string;
  title: string;
  status: string;
  priority: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  spent_model_minor: number;
}

/* ------------------------------------------------------------------ world layout */

export interface LayoutPoint {
  region_id: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
}

export interface WorldLayout {
  tenant_id: string;
  principal_id: string;
  layout_version: number;
  regions: LayoutPoint[];
  viewport?: { zoom: number; center_x?: number; center_y?: number };
  updated_at?: string;
}

export interface WorldLayoutResponse {
  layout: WorldLayout | null;
  layout_version: number;
  source: 'generated_default' | 'saved';
}

/* ------------------------------------------------------------------ regions */

export interface RegionTemplate {
  template_id: string;
  name: string;
  objective: string;
  roles: string[];
  capabilities: string[];
  forbidden: string[];
  memory: string;
  ui: string[];
  acceptance: string;
  scope: 'current' | 'legacy-retained';
}

export interface RegionTemplatesResponse {
  templates: RegionTemplate[];
  current_template_count: number;
  retained_template_count: number;
  problems: string[];
}

export interface RegionCapacity {
  region_id: string;
  workers: number;
  observers: number;
  max_workers: number;
  max_observers: number;
  sessions: unknown[];
}

export interface RegionDrain {
  region_id: string;
  state: string;
  active_sessions: number;
  suspended_sessions: number;
  live_deployments: number;
  open_tasks: number;
  open_task_ids: string[];
  drained: boolean;
}

/* ------------------------------------------------------------------ models + vault */

export interface ModelProviderView {
  id: string;
  slug: string;
  kind: string;
  display_name: string;
  base_url: string | null;
  models: string[];
  health: string;
  enabled: boolean;
}

export interface ModelProfileView {
  id: string;
  slug: string;
  display_name: string;
  config: Record<string, unknown>;
  max_sensitivity: string;
}

export interface ModelConnectionResult {
  provider: ModelProviderView;
  profile: {
    slug: string;
    display_name: string;
    max_sensitivity: string;
    primary: { provider_slug: string; model: string };
  };
  secret: SecretView;
}

export interface SecretView {
  secret_id: string;
  name: string;
  provider_kind: string;
  scopes: string[];
  created_at: string;
  rotated_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

/* ------------------------------------------------------------------ capability + control */

export interface CapabilityRow {
  capability_id: string;
  name: string;
  version: number;
  description: string;
  input_schema_ref: string;
  output_schema_ref: string;
  read_only: boolean;
  side_effects: boolean;
  risk: string;
  approval: string;
  lease_mode: string;
  async: boolean;
  cancel_supported: boolean;
  supports_result_query: boolean;
  unknown_result_policy: string;
  max_sensitivity: string;
  timeout_seconds: number;
}

export interface StopState {
  stopped: boolean;
  stoppedAt?: string | null;
  stoppedBy?: string | null;
  reason: string | null;
}

export interface HealthView {
  status: string;
  service: string;
  version: string;
  started_at: string;
}

export interface SystemMetrics {
  generated_at: string;
  tasks_by_status: Record<string, number>;
  approvals_waiting: number;
  approvals_expired_24h: number;
  nodes: Record<string, number>;
  regions_by_state: Record<string, number>;
  outbox_pending: number;
  tool_operations_unknown: number;
  events_total: number;
  model_spend_24h_minor: number;
  open_alerts: number;
}

export interface WindowMetrics {
  window: { since: string; until: string };
  tasks: {
    total: number;
    by_status: Record<string, number>;
    succeeded: number;
    failed: number;
    result_unknown: number;
    cancelled: number;
  };
  retries: number;
  lease_conflicts: number;
  spent_model_minor: number;
  feedback: Record<string, number>;
  failure_rate: number;
}

export interface DataInventory {
  generated_at: string;
  counts: Record<string, number>;
  by_sensitivity: Record<string, Record<string, number>>;
  vault_material_included: boolean;
}

export interface AlertRow {
  alert_id?: string;
  id?: string;
  category?: string;
  summary?: string;
  severity?: string;
  raised_at?: string;
  acknowledged_at?: string | null;
}

/* ------------------------------------------------------------------ discovery / replica / creator */

export interface DiscoveryQuery {
  query_id: string;
  name: string;
  goal: string;
  topics: string[];
  tech_stack: string[];
  deployment: string;
  resource_limit: string;
  license_preference: string[];
  exclusions: string[];
  sources: string[];
  requirement_version: string;
  created_at: string;
}

export interface DiscoveryCandidate {
  candidate_id: string;
  query_id: string;
  name: string;
  repo_url: string;
  canonical_repo_url: string;
  source_evidence: string[];
  selected: boolean;
}

export interface ReplicaSpec {
  spec_id: string;
  proposal_id: string | null;
  name: string;
  capability: string;
  spec_hash: string;
  status: string;
  canary_percent: number;
  created_by: string;
  approved_by: string | null;
  spec: {
    goal: string;
    inputs: Record<string, unknown>;
    outputs: Record<string, unknown>;
    non_goals: string[];
    compatibility: string[];
    resource_limits: { maxInputChars: number; maxOutputChars: number; timeoutMs: number };
    data_boundary: string;
    license_review: { source: string; decision: string; restrictions: string[] };
    acceptance: string[];
    necessity_evidence: { candidate: string; failure: string; evidence: string }[];
    rollback: Record<string, unknown>;
  };
  created_at: string;
}

export interface Blueprint {
  blueprint_id: string;
  slug: string;
  title: string;
  purpose: string;
  region_kind: string;
  version: number;
  status: string;
  capabilities: string[];
  roles: string[];
  memory_scopes: string[];
  capacity: { workers: number; observers: number };
  rollout: { steps: string[] };
  provider_candidates: { name: string; source: string; license: string }[];
  ui_spec: { title: string; nodes: unknown[] };
  tests: string[];
  exit_plan: { steps: string[]; dataHandling: string };
  created_at: string;
}

export interface DeviceRow {
  device_id: string;
  name: string;
  platform: string;
  channel: string;
  status: string;
  app_health: string;
  adb_health: string;
  app_version: string | null;
  last_app_seen_at: string | null;
  last_adb_seen_at: string | null;
}

export interface NewsSource {
  id: string;
  tenantId: string;
  name: string;
  url: string;
  topics: string[];
  timezone: string;
  cadenceMinutes: number;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  active: boolean;
  cursor: string | null;
  lastFetchedAt: string | null;
}

/* ------------------------------------------------------------------ calls */

export const api = {
  login: (username: string, password: string) =>
    request<{ user: SessionUser }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  logout: () => request<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' }),

  me: () => request<{ user: SessionUser | null }>('/api/v1/auth/me'),

  health: () => request<HealthView>('/api/v1/health'),

  projection: () => request<WorldView>('/api/v1/world/projection'),

  worldLayout: () => request<WorldLayoutResponse>('/api/v1/world/layout'),

  saveWorldLayout: (input: {
    regions: LayoutPoint[];
    viewport?: { zoom: number; center_x?: number; center_y?: number };
    expected_version: number;
  }) =>
    request<{ layout: WorldLayout }>('/api/v1/world/layout', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),

  /* agents */
  agents: () => request<{ agents: AgentRow[] }>('/api/v1/agents'),

  agent: (id: string) => request<AgentDetail>(`/api/v1/agents/${encodeURIComponent(id)}`),

  agentDefinitions: () =>
    request<{ definitions: AgentDefinitionRow[] }>('/api/v1/agents/definitions'),

  crashedAgents: () => request<{ crashed: CrashedAgent[] }>('/api/v1/agents/crashed'),

  pauseAgent: (id: string) =>
    request<{ agent: unknown }>(`/api/v1/agents/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'paused from console' }),
    }),

  resumeAgent: (id: string) =>
    request<{ agent: unknown }>(`/api/v1/agents/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'resumed from console' }),
    }),

  sendMessage: (id: string, message: string) =>
    request<{
      message_id: string;
      kind: string;
      /** `accepted`: the agent runtime answers in its own time and the reply is posted as a message. */
      status?: 'accepted';
      reply?: { content: string; provider_slug: string; model: string };
      model_error?: { code: string; message: string };
    }>(`/api/v1/agents/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  /* tasks */
  tasks: (limit = 30) =>
    request<{ tasks: TaskRow[]; next_cursor: string | null }>(`/api/v1/tasks?limit=${limit}`),

  task: (id: string) => request<TaskDetail>(`/api/v1/tasks/${encodeURIComponent(id)}`),

  cancelTask: (id: string, reason: string) =>
    request<{ cancel: unknown }>(`/api/v1/tasks/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  /* regions */
  regionTemplates: () => request<RegionTemplatesResponse>('/api/v1/regions/templates'),

  regionCapacity: (id: string) =>
    request<RegionCapacity>(`/api/v1/regions/${encodeURIComponent(id)}/capacity`),

  regionDrain: (id: string) =>
    request<{ drain: RegionDrain }>(`/api/v1/regions/${encodeURIComponent(id)}/drain`),

  regionTasks: (id: string) =>
    request<{ tasks: TaskView[] }>(`/api/v1/regions/${encodeURIComponent(id)}/tasks`),

  /* approvals */
  approvals: () => request<{ approvals: ApprovalDetail[] }>('/api/v1/approvals'),

  approval: (id: string) =>
    request<{ approval: ApprovalDetail }>(`/api/v1/approvals/${encodeURIComponent(id)}`),

  decide: (id: string, decision: 'approve' | 'reject', proposalHash?: string) =>
    request<{ ok: boolean }>(`/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(proposalHash === undefined ? {} : { proposal_hash: proposalHash }),
      }),
    }),

  /* control */
  control: () => request<{ stop: StopState }>('/api/v1/control'),

  mayStartWork: () => request<{ allowed: boolean }>('/api/v1/control/may-start-work'),

  stop: (reason: string) =>
    request<{ ok: boolean }>('/api/v1/control/stop', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  resume: (reason: string) =>
    request<{ ok: boolean }>('/api/v1/control/resume', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  /* models + vault */
  modelProviders: () => request<{ providers: ModelProviderView[] }>('/api/v1/models/providers'),

  modelProfiles: () => request<{ profiles: ModelProfileView[] }>('/api/v1/models/profiles'),

  connectModelProvider: (input: {
    slug: string;
    displayName: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    maxSensitivity: string;
  }) =>
    request<ModelConnectionResult>('/api/v1/models/providers', {
      method: 'POST',
      body: JSON.stringify({
        slug: input.slug,
        display_name: input.displayName,
        base_url: input.baseUrl,
        model: input.model,
        api_key: input.apiKey,
        max_sensitivity: input.maxSensitivity,
      }),
    }),

  testModelProvider: (slug: string) =>
    request<{
      health: { state: string; checked_at: string; detail?: string };
      provider: ModelProviderView;
    }>(`/api/v1/models/providers/${encodeURIComponent(slug)}/test`, { method: 'POST' }),

  disableModelProvider: (slug: string) =>
    request<{ provider: ModelProviderView }>(
      `/api/v1/models/providers/${encodeURIComponent(slug)}/disable`,
      { method: 'POST' },
    ),

  vaultSecrets: () => request<{ secrets: SecretView[] }>('/api/v1/vault/secrets'),

  /* capability catalogue */
  capabilities: () => request<{ capabilities: CapabilityRow[] }>('/api/v1/capabilities'),

  /* metrics + governance */
  systemMetrics: () => request<{ metrics: SystemMetrics }>('/api/v1/metrics'),

  windowMetrics: (days = 7) => request<WindowMetrics>(`/api/v1/optimization/metrics?days=${days}`),

  alerts: () => request<{ alerts: AlertRow[] }>('/api/v1/alerts'),

  dataInventory: () => request<{ inventory: DataInventory }>('/api/v1/data/inventory'),

  /* discovery / replica / creator */
  discoveryQueries: () => request<{ queries: DiscoveryQuery[] }>('/api/v1/discovery/queries'),

  discoveryCandidates: () =>
    request<{ candidates: DiscoveryCandidate[] }>('/api/v1/discovery/candidates'),

  replicaSpecs: () => request<{ specs: ReplicaSpec[] }>('/api/v1/replica/specs'),

  blueprints: () => request<{ blueprints: Blueprint[] }>('/api/v1/creator/blueprints'),

  /* devices + news */
  devices: () => request<{ devices: DeviceRow[] }>('/api/v1/devices'),

  newsSources: () => request<{ sources: NewsSource[] }>('/api/v1/news/sources'),

  newsDigests: () => request<{ digests: unknown[] }>('/api/v1/news/digests'),

  /* continuity */
  continuityPending: () => request<{ tasks: unknown[] }>('/api/v1/continuity/pending'),
};
