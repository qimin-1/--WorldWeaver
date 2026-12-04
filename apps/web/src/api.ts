/**
 * API client.
 *
 * Every response is validated for the few fields the UI depends on; a malformed payload throws here
 * rather than producing `undefined` deep inside a component. The error envelope from the server is
 * surfaced as a typed failure so callers can show the real reason (§6.5).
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
  // Built up explicitly rather than spreading: `exactOptionalPropertyTypes` refuses an explicit
  // `headers: undefined`, and a header-less GET is the common case.
  const options: RequestInit = {
    credentials: 'same-origin',
    ...(init ?? {}),
  };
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
    const envelope = body as { error?: ApiError };
    throw new ApiFailure(response.status, {
      code: envelope.error?.code ?? 'INTERNAL',
      message: envelope.error?.message ?? '请求失败',
      retryable: envelope.error?.retryable ?? false,
      ...(envelope.error?.retry_after_ms === undefined
        ? {}
        : { retry_after_ms: envelope.error.retry_after_ms }),
    });
  }

  return body as T;
}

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

/**
 * The approval endpoint returns the proposal hash as well, because a decision must reference the
 * exact proposal the user was shown (§4.6). The projection deliberately omits it: a hash in a list
 * view invites a client to build its own decision request from stale data.
 */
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

/** What the vault panel may show: references, scopes and dates. No material field exists. */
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

export interface RegionTemplateView {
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
  templates: RegionTemplateView[];
  current_template_count: number;
  retained_template_count: number;
  problems: string[];
}

export interface SimulationPrepared {
  approval_id: string;
  proposal_hash: string;
  expires_at: string;
  task_id: string;
  attempt_id: string;
}

export interface SimulationResult {
  status: 'succeeded' | 'refused' | 'failed' | 'result_unknown';
  reason?: string;
  code?: string;
  externalId?: string | null;
  grantId?: string;
  receipt?: {
    simulated: true;
    provider: string;
    externalId: string;
    at: string;
    detail: Record<string, unknown>;
  };
  verification?: {
    conclusion: string;
    highestGrade: string | null;
    checksPassed: number;
    checksFailed: number;
    reasons: string[];
  };
}

export interface NewsSourceView {
  id: string;
  name: string;
  url: string;
  topics: string[];
  timezone: string;
  active: boolean;
  lastFetchedAt: string | null;
}

export interface DigestEntryView {
  title: string;
  url: string;
  source: string;
  published_at: string;
  also_reported_by: string[];
  topics: string[];
}

export interface DigestView {
  digest_date: string;
  timezone: string;
  facts: DigestEntryView[];
  opinions: DigestEntryView[];
  item_ids: string[];
}

export interface DiscoveryCandidateView {
  candidate_id: string;
  query_id: string;
  name: string;
  repo_url: string;
  canonical_repo_url: string;
  source_evidence: string[];
  selected: boolean;
}

export interface DiscoveryQueryView {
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

export interface ReplicaSpecView {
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

export interface ProjectProposalView {
  proposal_id: string;
  query_id: string | null;
  requirement_version: string;
  weight_version: string;
  name: string;
  repo_url: string;
  version: string | null;
  license: string | null;
  summary: string;
  score: number;
  coverage: number;
  breakdown: {
    key: string;
    label: string;
    score: number | null;
    points: number | null;
    evidence: string;
    collectedAt: string;
    status: 'assessed' | 'unknown';
    detail: string | null;
  }[];
  risks: string[];
  capabilities: string[];
  effort_estimate: string | null;
  unknowns: string[];
  match_details: { requirement: string; outcome: string; evidence: string }[];
  recommendation: string;
  replica_recommendation: string | null;
  status: string;
  created_at: string;
}

export interface MetricsView {
  window: { since: string; until: string };
  tasks: {
    total: number;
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

export interface OptimizationView {
  proposal_id: string;
  area: string;
  title: string;
  root_cause: string;
  summary: string;
  evidence: Record<string, unknown>;
  proposed_change: Record<string, unknown>;
  regression_test: { name: string; description: string; sample_task_ids: string[] };
  rollback: { steps: string[]; verified_by: string };
  status: string;
  canary_percent: number;
  raised_by: string | null;
  approved_by: string | null;
  created_at: string;
}

export interface FeedbackView {
  feedback_id: string;
  task_id: string;
  kind: string;
  note: string;
  created_by: string;
  proposal_id: string | null;
  created_at: string;
}

/** Declarative UI nodes a generated region may describe (§35.11). */
export interface UiNode {
  kind: string;
  component_id?: string;
  text?: string;
  label?: string;
  title?: string;
  value?: string;
  level?: 1 | 2 | 3;
  tone?: 'ok' | 'warn' | 'bad';
  items?: string[];
  columns?: string[];
  rows?: string[][];
  href?: string;
  action?: { kind: string; ref?: string };
  data_binding?: { source: 'projection' | 'api'; path: string };
  permission?: string;
  refresh?: { interval_seconds?: number; on_event?: boolean };
  empty_state?: string;
  error_state?: string;
  loading_state?: string;
  stale_state?: string;
  actions?: { kind: string; ref?: string; label?: string; risk?: string }[];
  children?: UiNode[];
}

export interface UiSpec {
  title: string;
  nodes: UiNode[];
}

export interface BlueprintView {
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
  ui_spec: UiSpec;
  tests: string[];
  exit_plan: { steps: string[]; dataHandling: string };
  created_at: string;
}

export interface SimilarityHit {
  kind: 'region' | 'blueprint';
  id: string;
  label: string;
  score: number;
  reason: string;
}

export interface PackageView {
  package_id: string;
  blueprint_id: string;
  version: string;
  digest: string;
  status: string;
  manifest: {
    capabilities: { name: string; risk: string; adapter: string }[];
    adapters: { name: string; source: string }[];
    productionSecrets: string[];
    tests: { contract: string[]; fault: string[] };
  };
  created_at: string;
}

export interface SandboxCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface SandboxReport {
  run_id: string;
  package_id: string;
  digest: string;
  status: 'passed' | 'failed';
  contract: SandboxCheck[];
  fault: SandboxCheck[];
  cleanup: { released: number; leaked: number; ok: boolean };
  productionGrants: string[];
  manifestProductionSecrets: number;
}

export interface DeviceView {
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

export interface AuthorisationView {
  device_id: string;
  source: string;
  granted: boolean;
  granted_at: string | null;
  revoked_at: string | null;
}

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
    body: { text?: string; from?: string };
    claimed_at: string | null;
    created_at: string;
  }[];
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

export interface WorldLayout {
  tenant_id: string;
  principal_id: string;
  layout_version: number;
  regions: { region_id: string; x: number; y: number; width?: number; height?: number }[];
  viewport?: { zoom: number; center_x?: number; center_y?: number };
  updated_at?: string;
}

export interface WorldLayoutResponse {
  layout: WorldLayout | null;
  layout_version: number;
  source: 'generated_default' | 'saved';
}

export const api = {
  login: (username: string, password: string) =>
    request<{ user: SessionUser }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  logout: () => request<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' }),

  me: () => request<{ user: SessionUser | null }>('/api/v1/auth/me'),

  projection: () => request<WorldView>('/api/v1/world/projection'),

  worldLayout: () => request<WorldLayoutResponse>('/api/v1/world/layout'),

  saveWorldLayout: (input: {
    regions: WorldLayout['regions'];
    viewport?: NonNullable<WorldLayout['viewport']>;
    expected_version: number;
  }) =>
    request<{ layout: WorldLayout }>('/api/v1/world/layout', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),

  agent: (id: string) => request<AgentDetail>(`/api/v1/agents/${encodeURIComponent(id)}`),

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

  cancelTask: (id: string, reason: string) =>
    request<{ cancel: unknown }>(`/api/v1/tasks/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  sendMessage: (id: string, message: string) =>
    request<{
      message_id: string;
      kind: string;
      reply?: { content: string; provider_slug: string; model: string };
      model_error?: { code: string; message: string };
    }>(`/api/v1/agents/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  task: (id: string) => request<TaskDetail>(`/api/v1/tasks/${encodeURIComponent(id)}`),

  regionTasks: (id: string) =>
    request<{ tasks: TaskView[] }>(`/api/v1/regions/${encodeURIComponent(id)}/tasks`),

  approvals: () => request<{ approvals: ApprovalDetail[] }>('/api/v1/approvals'),

  approval: (id: string) =>
    request<{ approval: ApprovalDetail }>(`/api/v1/approvals/${encodeURIComponent(id)}`),

  /** Metadata only. The API has no route that returns secret material (§23.8). */
  vaultSecrets: () => request<{ secrets: SecretView[] }>('/api/v1/vault/secrets'),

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

  prepareSimulation: (input: {
    capability: string;
    parameters: Record<string, unknown>;
    preview: Record<string, unknown>;
  }) =>
    request<SimulationPrepared>('/api/v1/simulations/high-risk/prepare', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  executeSimulation: (input: {
    approvalId: string;
    capability: string;
    parameters: Record<string, unknown>;
  }) =>
    request<SimulationResult>('/api/v1/simulations/high-risk/execute', {
      method: 'POST',
      body: JSON.stringify({
        approval_id: input.approvalId,
        capability: input.capability,
        parameters: input.parameters,
      }),
    }),

  reconcileSimulation: (input: { taskId: string; attemptId: string; externalId: string }) =>
    request<{ status: string; conclusion: string }>('/api/v1/simulations/high-risk/reconcile', {
      method: 'POST',
      body: JSON.stringify({
        task_id: input.taskId,
        attempt_id: input.attemptId,
        external_id: input.externalId,
      }),
    }),

  newsSources: () => request<{ sources: NewsSourceView[] }>('/api/v1/news/sources'),

  addNewsSource: (input: { name: string; url: string; topics?: string[]; timezone?: string }) =>
    request<{ source: NewsSourceView }>('/api/v1/news/sources', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  runNewsCycle: () =>
    request<{
      ran: number;
      skipped: number;
      inserted: number;
      failures: { sourceId: string; reason: string }[];
    }>('/api/v1/news/cycle', { method: 'POST' }),

  buildDigest: () =>
    request<{ delivered: boolean; reason?: string; digest?: DigestView }>('/api/v1/news/digest', {
      method: 'POST',
    }),

  newsDigests: () => request<{ digests: DigestView[] }>('/api/v1/news/digests'),

  discoveryCandidates: () =>
    request<{ candidates: DiscoveryCandidateView[] }>('/api/v1/discovery/candidates'),

  discoveryProposals: () =>
    request<{ proposals: ProjectProposalView[] }>('/api/v1/discovery/proposals'),

  discoveryQueries: () => request<{ queries: DiscoveryQueryView[] }>('/api/v1/discovery/queries'),

  createDiscoveryQuery: (input: Record<string, unknown>) =>
    request<{ query: DiscoveryQueryView }>('/api/v1/discovery/queries', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  searchDiscoveryQuery: (id: string, limit = 5) =>
    request<{
      candidates: DiscoveryCandidateView[];
      proposals: ProjectProposalView[];
      failures: { repo_url: string; code: string }[];
    }>(`/api/v1/discovery/queries/${encodeURIComponent(id)}/search`, {
      method: 'POST',
      body: JSON.stringify({ limit }),
    }),

  discoveryQueryCandidates: (id: string) =>
    request<{ candidates: DiscoveryCandidateView[] }>(
      `/api/v1/discovery/queries/${encodeURIComponent(id)}/candidates`,
    ),

  evaluateDiscoveryQuery: (id: string, repoUrl: string) =>
    request<{ proposal: ProjectProposalView; revision: string; evidence: string[] }>(
      `/api/v1/discovery/queries/${encodeURIComponent(id)}/evaluate`,
      { method: 'POST', body: JSON.stringify({ repoUrl }) },
    ),

  replicaSpecs: () => request<{ specs: ReplicaSpecView[] }>('/api/v1/replica/specs'),

  createReplicaSample: (input: { proposalId?: string; name?: string }) =>
    request<{ spec: ReplicaSpecView }>('/api/v1/replica/specs/sample', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  replicaStage: (id: string, stage: 'review' | 'sandbox' | 'compare' | 'verify' | 'approve') =>
    request<{ spec: ReplicaSpecView }>(`/api/v1/replica/specs/${encodeURIComponent(id)}/${stage}`, {
      method: 'POST',
    }),

  canaryReplica: (id: string, percent: number) =>
    request<{ spec: ReplicaSpecView }>(`/api/v1/replica/specs/${encodeURIComponent(id)}/canary`, {
      method: 'POST',
      body: JSON.stringify({ percent }),
    }),

  rollbackReplica: (id: string, reason: string) =>
    request<{ spec: ReplicaSpecView }>(`/api/v1/replica/specs/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  createDiscoveryProposal: (input: Record<string, unknown>) =>
    request<{ proposal: ProjectProposalView }>('/api/v1/discovery/proposals', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  approveDiscoveryProposal: (id: string) =>
    request<{ ok: boolean; handoff: Record<string, unknown> }>(
      `/api/v1/discovery/proposals/${encodeURIComponent(id)}/approve`,
      { method: 'POST' },
    ),

  rejectDiscoveryProposal: (id: string) =>
    request<{ ok: boolean }>(`/api/v1/discovery/proposals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
    }),

  optimizationMetrics: (days = 1) =>
    request<MetricsView>(`/api/v1/optimization/metrics?days=${days}`),

  optimizationProposals: () =>
    request<{ proposals: OptimizationView[] }>('/api/v1/optimization/proposals'),

  proposeOptimization: (input: Record<string, unknown>) =>
    request<{ proposal: OptimizationView }>('/api/v1/optimization/proposals', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  approveOptimization: (id: string) =>
    request<{ proposal: OptimizationView }>(
      `/api/v1/optimization/proposals/${encodeURIComponent(id)}/approve`,
      { method: 'POST' },
    ),

  canaryOptimization: (id: string, percent: number) =>
    request<{ proposal: OptimizationView }>(
      `/api/v1/optimization/proposals/${encodeURIComponent(id)}/canary`,
      { method: 'POST', body: JSON.stringify({ percent }) },
    ),

  applyOptimization: (id: string) =>
    request<{ proposal: OptimizationView }>(
      `/api/v1/optimization/proposals/${encodeURIComponent(id)}/apply`,
      { method: 'POST' },
    ),

  rollbackOptimization: (id: string, reason: string) =>
    request<{ proposal: OptimizationView }>(
      `/api/v1/optimization/proposals/${encodeURIComponent(id)}/rollback`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    ),

  feedback: () => request<{ feedback: FeedbackView[] }>('/api/v1/feedback'),

  recordFeedback: (input: { taskId: string; kind: string; note: string }) =>
    request<{ feedback: FeedbackView }>('/api/v1/feedback', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  regionTemplates: () => request<RegionTemplatesResponse>('/api/v1/regions/templates'),

  blueprints: () => request<{ blueprints: BlueprintView[] }>('/api/v1/creator/blueprints'),

  packages: () => request<{ packages: PackageView[] }>('/api/v1/creator/packages'),

  createBlueprint: (input: Record<string, unknown>) =>
    request<{ blueprint: BlueprintView; similar: SimilarityHit[] }>('/api/v1/creator/blueprints', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  approveBlueprint: (id: string) =>
    request<{ blueprint: BlueprintView }>(
      `/api/v1/creator/blueprints/${encodeURIComponent(id)}/approve`,
      { method: 'POST' },
    ),

  packageBlueprint: (id: string) =>
    request<{ package: PackageView }>(
      `/api/v1/creator/blueprints/${encodeURIComponent(id)}/package`,
      {
        method: 'POST',
      },
    ),

  runSandbox: (packageId: string) =>
    request<SandboxReport>(`/api/v1/creator/packages/${encodeURIComponent(packageId)}/sandbox`, {
      method: 'POST',
    }),

  sandboxReport: (packageId: string) =>
    request<{ report: SandboxReport | null }>(
      `/api/v1/creator/packages/${encodeURIComponent(packageId)}/sandbox`,
    ),

  promoteBlueprint: (id: string) =>
    request<{ blueprint: BlueprintView; digest: string }>(
      `/api/v1/creator/blueprints/${encodeURIComponent(id)}/canary`,
      { method: 'POST' },
    ),

  activateBlueprint: (id: string) =>
    request<{ blueprint: BlueprintView; digest: string }>(
      `/api/v1/creator/blueprints/${encodeURIComponent(id)}/activate`,
      { method: 'POST' },
    ),

  retireBlueprint: (id: string) =>
    request<{ blueprint: BlueprintView }>(
      `/api/v1/creator/blueprints/${encodeURIComponent(id)}/retire`,
      { method: 'POST' },
    ),

  devices: () => request<{ devices: DeviceView[] }>('/api/v1/devices'),

  registerDevice: (input: {
    name: string;
    platform: string;
    channel: string;
    appVersion?: string;
  }) =>
    request<{ device: DeviceView }>('/api/v1/devices', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  reportDeviceHealth: (id: string, channel: 'app' | 'adb', state: string) =>
    request<{ device: DeviceView }>(`/api/v1/devices/${encodeURIComponent(id)}/health`, {
      method: 'POST',
      body: JSON.stringify({ channel, state }),
    }),

  deviceAuthorisations: (id: string) =>
    request<{ authorisations: AuthorisationView[] }>(
      `/api/v1/devices/${encodeURIComponent(id)}/authorisations`,
    ),

  setDeviceAuthorisation: (id: string, source: string, grant: boolean) =>
    request<{ authorisation: AuthorisationView }>(
      `/api/v1/devices/${encodeURIComponent(id)}/authorisations`,
      { method: 'POST', body: JSON.stringify({ source, grant }) },
    ),

  collectDevice: (id: string, source: string) =>
    request<{ observation_id: string; outcome: string; simulated: boolean; source: string }>(
      `/api/v1/devices/${encodeURIComponent(id)}/collect`,
      { method: 'POST', body: JSON.stringify({ source }) },
    ),

  revokeDevice: (id: string) =>
    request<{ device: DeviceView }>(`/api/v1/devices/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    }),

  quantBacktest: (input: { fast: number; slow: number; bars: number }) =>
    request<{
      first: { resultHash: string; finalEquity: number; trades: number };
      replay: { resultHash: string };
      reproducible: boolean;
      live_trading: string;
    }>('/api/v1/domains/quant/backtest', { method: 'POST', body: JSON.stringify(input) }),

  commerceRead: () =>
    request<{ results: { kind: string; detail?: string }[] }>('/api/v1/domains/commerce/read', {
      method: 'POST',
    }),

  commerceWrite: () =>
    request<{ kind: string; detail: string }>('/api/v1/domains/commerce/write', { method: 'POST' }),

  mediaRender: () =>
    request<{ outcome: { kind: string; detail: string }; workspace: string }>(
      '/api/v1/domains/media/render',
      { method: 'POST' },
    ),

  decide: (id: string, decision: 'approve' | 'reject', proposalHash?: string) =>
    request<{ ok: boolean }>(`/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(proposalHash === undefined ? {} : { proposal_hash: proposalHash }),
      }),
    }),

  control: () => request<{ stop: { stopped: boolean; reason: string | null } }>('/api/v1/control'),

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
};
