/**
 * JSON Schemas for the public documents of WH-SPEC-001.
 *
 * The specification makes JSON Schema the single source of truth for external contracts
 * (§28.2 "Schema 为对外事实来源", §48.1 WP-00-04). These documents are deliberately kept in
 * one package so a route, an event producer and a test cannot drift into three private
 * shapes. TypeScript interfaces in `types.ts` mirror the schemas; `validate.ts` enforces the
 * schema at runtime.
 *
 * Draft-07 is used because Ajv 8 implements it without an extra vocabulary import. That is
 * an implementation detail, not part of the contract: the schema text is what is published.
 */

export type JsonSchema = Readonly<Record<string, unknown>>;

const SENSITIVITY = ['public', 'internal', 'private', 'sensitive', 'secret'] as const;
const RISK = ['R0', 'R1', 'R2', 'R3', 'R4'] as const;
const LEASE_MODES = ['shared', 'limited', 'exclusive', 'resource_exclusive'] as const;
const APPROVALS = ['none', 'policy', 'human_required', 'forbidden'] as const;
const UNKNOWN_POLICIES = ['reconcile_before_retry', 'fail', 'query_then_retry'] as const;

/**
 * Common timestamp shape: RFC 3339 with a timezone (§6.2).
 *
 * A pattern rather than `format: date-time` so validation does not depend on the optional
 * `ajv-formats` plugin: a deployment that forgets the plugin must not silently stop checking
 * timestamps.
 */
const TIMESTAMP: JsonSchema = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$',
};

const ID: JsonSchema = { type: 'string', minLength: 1 };

function object(
  properties: Readonly<Record<string, JsonSchema>>,
  required: readonly string[],
  additionalProperties = false,
): JsonSchema {
  return {
    type: 'object',
    properties,
    required: [...required],
    additionalProperties,
  };
}

function array(items: JsonSchema, minItems = 0): JsonSchema {
  return { type: 'array', items, minItems };
}

function stringArray(minItems = 0): JsonSchema {
  return array({ type: 'string', minLength: 1 }, minItems);
}

// ---------------------------------------------------------------------------
// §7.2 Event envelope
// ---------------------------------------------------------------------------

export const EVENT_ENVELOPE: JsonSchema = object(
  {
    spec_version: { type: 'string', pattern: '^[0-9]+\\.[0-9]+$' },
    event_id: ID,
    event_type: { type: 'string', pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$' },
    event_version: { type: 'integer', minimum: 1 },
    tenant_id: ID,
    occurred_at: TIMESTAMP,
    received_at: TIMESTAMP,
    source: object({ kind: ID, id: ID, node_id: ID }, ['kind', 'id']),
    subject: object({ kind: ID, id: ID }, ['kind', 'id']),
    principal_id: ID,
    agent_instance_id: ID,
    region_id: ID,
    presence_session_id: ID,
    task_id: ID,
    attempt_id: ID,
    trace_id: ID,
    correlation_id: ID,
    causation_id: ID,
    idempotency_key: ID,
    sensitivity: { type: 'string', enum: [...SENSITIVITY] },
    data: { type: 'object' },
    integrity: object({ previous_hash: { type: 'string' }, hash: { type: 'string' } }, [
      'previous_hash',
      'hash',
    ]),
    sequence: { type: 'integer', minimum: 1 },
  },
  [
    'spec_version',
    'event_id',
    'event_type',
    'event_version',
    'tenant_id',
    'occurred_at',
    'received_at',
    'source',
    'subject',
    'sensitivity',
    'data',
  ],
);

// ---------------------------------------------------------------------------
// §37.1 AgentDefinition
// ---------------------------------------------------------------------------

/**
 * The published definition document. `version` is the immutable version an instance pins;
 * the mutable `agent_definitions` row only records the highest published number.
 */
export const AGENT_DEFINITION: JsonSchema = {
  type: 'object',
  properties: {
    id: ID,
    tenant_id: ID,
    slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9.-]*$' },
    display_name: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
    role: {
      type: 'string',
      enum: [
        'general_manager',
        'region_manager',
        'worker',
        'npc',
        'observer',
        'verifier',
        'archivist',
        'region_creator',
        'optimizer',
      ],
    },
    status: { type: 'string', enum: ['draft', 'active', 'paused', 'archived'] },
    model_policy: { $ref: '#/$defs/ModelPolicy' },
    region_access: { type: 'array', items: { $ref: '#/$defs/RegionAccess' } },
    memory_policy: { $ref: '#/$defs/MemoryPolicy' },
    budget_policy: { $ref: '#/$defs/BudgetPolicy' },
    trigger_policy: { type: 'object' },
    persona_artifact_ref: { type: ['string', 'null'] },
  },
  required: [
    'id',
    'tenant_id',
    'slug',
    'version',
    'role',
    'status',
    'model_policy',
    'memory_policy',
    'budget_policy',
  ],
  additionalProperties: false,
  $defs: {
    ModelPolicy: object({ profile_ref: ID, allowed_fallbacks: stringArray() }, ['profile_ref']),
    RegionAccess: object(
      {
        region_ref: ID,
        access: { type: 'string', enum: ['deny', 'observe', 'task_only', 'manage'] },
      },
      ['region_ref', 'access'],
    ),
    MemoryPolicy: object(
      {
        read_scopes: stringArray(),
        write_scope: ID,
        max_context_items: { type: 'integer', minimum: 0 },
      },
      ['read_scopes', 'write_scope'],
    ),
    BudgetPolicy: object(
      {
        max_model_cost: { type: 'number', minimum: 0 },
        max_steps: { type: 'integer', minimum: 1 },
        max_active_tasks: { type: 'integer', minimum: 0 },
      },
      [],
    ),
  },
};

// ---------------------------------------------------------------------------
// §37.2 RegionBlueprint
// ---------------------------------------------------------------------------

/**
 * `kind` accepts the three canonical region kinds (§10.1) plus the creator's sub-kinds.
 * `information`, `research` and `workspace` are virtual regions with a narrower purpose;
 * they are mapped to `virtual` before a real region row is created.
 */
export const REGION_BLUEPRINT: JsonSchema = object(
  {
    blueprint_id: ID,
    tenant_id: ID,
    version: { type: 'integer', minimum: 1 },
    kind: {
      type: 'string',
      enum: ['service', 'device', 'virtual', 'information', 'research', 'workspace'],
    },
    objective: { type: 'string', minLength: 20 },
    runtime_requirements: object(
      {
        required: object(
          {
            os: ID,
            arch: ID,
            gpu: { type: 'boolean' },
            memory_mb: { type: 'integer', minimum: 0 },
            disk_mb: { type: 'integer', minimum: 0 },
            network: ID,
            devices: stringArray(),
          },
          ['os', 'arch', 'network'],
        ),
        optional: object(
          {
            gpu: { type: 'boolean' },
            memory_mb: { type: 'integer', minimum: 0 },
            disk_mb: { type: 'integer', minimum: 0 },
            devices: stringArray(),
          },
          [],
        ),
        node_ids: stringArray(),
      },
      ['required'],
    ),
    roles: array(object({ name: ID, purpose: ID }, ['name', 'purpose']), 1),
    capabilities: stringArray(1),
    capacity: object(
      {
        max_workers: { type: 'integer', minimum: 0 },
        max_observers: { type: 'integer', minimum: 0 },
        max_running_tasks: { type: 'integer', minimum: 0 },
        max_queued_tasks: { type: 'integer', minimum: 0 },
        per_agent_tasks: { type: 'integer', minimum: 0 },
        admission_timeout_seconds: { type: 'integer', minimum: 0 },
        session_ttl_seconds: { type: 'integer', minimum: 1 },
      },
      ['max_workers', 'max_observers'],
    ),
    data_policy: object(
      {
        inputs: stringArray(),
        outputs: stringArray(),
        persistence_paths: stringArray(),
        retention_days: { type: 'integer', minimum: 0 },
        sensitivity: { type: 'string', enum: [...SENSITIVITY] },
      },
      ['inputs', 'outputs', 'retention_days', 'sensitivity'],
    ),
    memory_policy: object(
      {
        scopes: stringArray(),
        retention: ID,
        approval_required: { type: 'boolean' },
        cross_region_sharing: { type: 'boolean' },
      },
      ['scopes', 'retention', 'approval_required'],
    ),
    security_policy: object(
      {
        default_network: { type: 'string', enum: ['deny', 'allowlist', 'open'] },
        secrets: { type: 'string', enum: ['none', 'grant_only', 'vault'] },
        isolation: { type: 'string', enum: ['process', 'container', 'vm'] },
        allowed_secret_scopes: stringArray(),
      },
      ['default_network', 'secrets', 'isolation'],
    ),
    ui_proposal: object(
      {
        title: ID,
        components: array({ type: 'object' }),
      },
      ['title', 'components'],
    ),
    test_plan: object(
      {
        contract: stringArray(1),
        fault: stringArray(1),
        security: stringArray(1),
        recovery: stringArray(1),
      },
      ['contract', 'fault', 'security', 'recovery'],
    ),
    lifecycle_policy: object(
      {
        rollout_steps: stringArray(1),
        exit_steps: stringArray(1),
        data_handling: { type: 'string', minLength: 1 },
      },
      ['rollout_steps', 'exit_steps', 'data_handling'],
    ),
    approval_policy: object(
      {
        activation: { type: 'string', enum: ['human_required', 'policy'] },
        retirement: { type: 'string', enum: ['human_required', 'policy'] },
        capability_overrides: {
          type: 'object',
          additionalProperties: { type: 'string', enum: [...APPROVALS] },
        },
      },
      ['activation', 'retirement'],
    ),
    provider_candidates: array(
      object({ name: ID, source: ID, license: ID }, ['name', 'source', 'license']),
    ),
    created_by: ID,
    created_at: TIMESTAMP,
    status: ID,
  },
  [
    'blueprint_id',
    'tenant_id',
    'version',
    'kind',
    'objective',
    'runtime_requirements',
    'roles',
    'capabilities',
    'capacity',
    'data_policy',
    'memory_policy',
    'security_policy',
    'ui_proposal',
    'test_plan',
    'lifecycle_policy',
    'approval_policy',
  ],
);

// ---------------------------------------------------------------------------
// §37.3 Capability
// ---------------------------------------------------------------------------

export const CAPABILITY: JsonSchema = object(
  {
    capability_id: ID,
    name: { type: 'string', pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$' },
    version: { type: 'integer', minimum: 1 },
    description: { type: 'string', minLength: 1 },
    input_schema_ref: ID,
    output_schema_ref: ID,
    side_effects: { type: 'boolean' },
    read_only: { type: 'boolean' },
    risk: { type: 'string', enum: [...RISK] },
    idempotency: object(
      {
        required: { type: 'boolean' },
        key_fields: stringArray(),
        supports_result_query: { type: 'boolean' },
      },
      ['required', 'key_fields', 'supports_result_query'],
    ),
    concurrency: object(
      {
        lease_mode: { type: 'string', enum: [...LEASE_MODES] },
        resource_key_template: { type: 'string' },
        max_parallel: { type: 'integer', minimum: 1 },
      },
      ['lease_mode', 'max_parallel'],
    ),
    execution: object(
      {
        async: { type: 'boolean' },
        timeout_seconds: { type: 'integer', minimum: 1 },
        cancel_supported: { type: 'boolean' },
        unknown_result_policy: { type: 'string', enum: [...UNKNOWN_POLICIES] },
      },
      ['async', 'timeout_seconds', 'cancel_supported', 'unknown_result_policy'],
    ),
    security: object(
      {
        data_sensitivity: { type: 'string', enum: [...SENSITIVITY] },
        approval: { type: 'string', enum: [...APPROVALS] },
        allowed_secret_scopes: stringArray(),
      },
      ['data_sensitivity', 'approval'],
    ),
    verification: object({ required_evidence: stringArray() }, ['required_evidence']),
  },
  [
    'capability_id',
    'name',
    'version',
    'description',
    'input_schema_ref',
    'output_schema_ref',
    'side_effects',
    'read_only',
    'risk',
    'idempotency',
    'concurrency',
    'execution',
    'security',
    'verification',
  ],
);

// ---------------------------------------------------------------------------
// §37.4 PresenceSession
// ---------------------------------------------------------------------------

export const PRESENCE_SESSION: JsonSchema = object(
  {
    session_id: ID,
    tenant_id: ID,
    agent_instance_id: ID,
    task_id: ID,
    region_id: ID,
    purpose: { type: 'string', enum: ['worker', 'observer'] },
    allowed_capabilities: stringArray(),
    data_scope: { type: 'object' },
    budget_remaining: { type: 'number', minimum: 0 },
    approval_policy_version: { type: 'integer', minimum: 1 },
    status: {
      type: 'string',
      enum: ['pending', 'active', 'suspended', 'expired', 'closed', 'revoked'],
    },
    created_at: TIMESTAMP,
    expires_at: TIMESTAMP,
    closed_at: TIMESTAMP,
    revocation_reason: { type: 'string' },
  },
  [
    'session_id',
    'tenant_id',
    'agent_instance_id',
    'task_id',
    'region_id',
    'purpose',
    'allowed_capabilities',
    'data_scope',
    'approval_policy_version',
    'status',
    'created_at',
    'expires_at',
  ],
);

// ---------------------------------------------------------------------------
// §37.5 Approval
// ---------------------------------------------------------------------------

export const APPROVAL: JsonSchema = object(
  {
    approval_id: ID,
    tenant_id: ID,
    task_id: ID,
    attempt_id: ID,
    capability: ID,
    risk: { type: 'string', enum: [...RISK] },
    proposal_hash: { type: 'string', pattern: '^sha256:' },
    preview: { type: 'object' },
    policy_version: { type: 'integer', minimum: 1 },
    status: {
      type: 'string',
      enum: [
        'proposed',
        'previewed',
        'awaiting_user',
        'approved',
        'rejected',
        'expired',
        'revoked',
        'consumed',
      ],
    },
    requested_by: ID,
    approved_by: { type: ['string', 'null'] },
    created_at: TIMESTAMP,
    expires_at: TIMESTAMP,
    consumed_at: { type: ['string', 'null'] },
    revoke_reason: { type: ['string', 'null'] },
  },
  [
    'approval_id',
    'tenant_id',
    'task_id',
    'attempt_id',
    'capability',
    'risk',
    'proposal_hash',
    'preview',
    'policy_version',
    'status',
    'requested_by',
    'created_at',
    'expires_at',
  ],
);

// ---------------------------------------------------------------------------
// §37.6 Verification
// ---------------------------------------------------------------------------

export const VERIFICATION: JsonSchema = object(
  {
    verification_id: ID,
    tenant_id: ID,
    task_id: ID,
    attempt_id: ID,
    criteria_version: { type: 'integer', minimum: 1 },
    verifier_principal_id: ID,
    evidence: array(
      object(
        {
          grade: { type: 'string', enum: ['E0', 'E1', 'E2', 'E3', 'E4'] },
          /** Where it came from (`provider:receipt`, `node:query`, ...). */
          source: ID,
          ref: ID,
          observedAt: TIMESTAMP,
        },
        ['grade', 'source', 'ref'],
      ),
    ),
    checks: array(
      object(
        {
          name: ID,
          expected: {},
          actual: {},
          passed: { type: 'boolean' },
          evidenceRef: ID,
          checked_at: TIMESTAMP,
        },
        ['name', 'expected', 'actual', 'passed'],
      ),
    ),
    conclusion: {
      type: 'string',
      enum: ['pending', 'passed', 'failed', 'inconclusive', 'not_required'],
    },
    failure_reason: { type: ['string', 'null'] },
    reverify_of: { type: ['string', 'null'] },
  },
  [
    'verification_id',
    'tenant_id',
    'task_id',
    'attempt_id',
    'criteria_version',
    'verifier_principal_id',
    'evidence',
    'checks',
    'conclusion',
  ],
);

// ---------------------------------------------------------------------------
// §37.7 PolicyDecision
// ---------------------------------------------------------------------------

export const POLICY_DECISION: JsonSchema = object(
  {
    decision_id: ID,
    tenant_id: ID,
    principal_id: ID,
    action: ID,
    resource_type: ID,
    resource_id: { type: ['string', 'null'] },
    context_summary: { type: 'object' },
    policy_version: { type: 'integer', minimum: 1 },
    decision: { type: 'string', enum: ['allow', 'deny'] },
    reason: { type: 'string', minLength: 1 },
    duration_ms: { type: 'number', minimum: 0 },
    trace_id: { type: ['string', 'null'] },
    occurred_at: TIMESTAMP,
  },
  [
    'decision_id',
    'tenant_id',
    'principal_id',
    'action',
    'resource_type',
    'policy_version',
    'decision',
    'reason',
    'occurred_at',
  ],
);

// ---------------------------------------------------------------------------
// §37.8 UIProjection
// ---------------------------------------------------------------------------

export const UI_PROJECTION: JsonSchema = object(
  {
    projection_version: { type: 'integer', minimum: 1 },
    as_of_sequence: { type: 'integer', minimum: 0 },
    as_of_event_id: { type: ['string', 'null'] },
    generated_at: TIMESTAMP,
    viewer_principal: ID,
    world: object(
      {
        regions: { type: 'array', items: { type: 'object' } },
        agents: { type: 'array', items: { type: 'object' } },
        links: { type: 'array', items: { type: 'object' } },
      },
      ['regions', 'agents', 'links'],
    ),
    permissions: { type: 'object' },
  },
  [
    'projection_version',
    'as_of_sequence',
    'generated_at',
    'viewer_principal',
    'world',
    'permissions',
  ],
);

// ---------------------------------------------------------------------------
// §16.3 MemoryRecord
// ---------------------------------------------------------------------------

export const MEMORY_RECORD: JsonSchema = object(
  {
    memory_id: ID,
    tenant_id: ID,
    scope: { type: 'string', enum: ['instance', 'task', 'agent', 'region', 'global', 'user'] },
    owner_id: ID,
    kind: { type: 'string', enum: ['working', 'episodic', 'semantic', 'procedural'] },
    content: { type: 'string', minLength: 1, maxLength: 4000 },
    content_structured: { type: 'object' },
    source_refs: stringArray(1),
    created_by: ID,
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    sensitivity: { type: 'string', enum: [...SENSITIVITY] },
    status: { type: 'string', enum: ['proposed', 'active', 'superseded', 'expired', 'deleted'] },
    version: { type: 'integer', minimum: 1 },
    valid_from: TIMESTAMP,
    valid_to: { type: ['string', 'null'] },
    expires_at: { type: ['string', 'null'] },
  },
  [
    'memory_id',
    'tenant_id',
    'scope',
    'owner_id',
    'kind',
    'content',
    'source_refs',
    'created_by',
    'sensitivity',
    'status',
    'version',
    'valid_from',
  ],
);

// ---------------------------------------------------------------------------
// §14.2 Observation
// ---------------------------------------------------------------------------

export const OBSERVATION: JsonSchema = object(
  {
    observation_id: ID,
    tenant_id: ID,
    node_id: { type: ['string', 'null'] },
    connector_id: ID,
    external_id: { type: ['string', 'null'] },
    subject_type: ID,
    subject_id: ID,
    observation_type: ID,
    schema_version: { type: 'integer', minimum: 1 },
    occurred_at: TIMESTAMP,
    observed_at: TIMESTAMP,
    received_at: TIMESTAMP,
    freshness_ttl_seconds: { type: 'integer', minimum: 0 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    sensitivity: { type: 'string', enum: [...SENSITIVITY] },
    quality_flags: stringArray(),
    dedup_key: ID,
    clock_suspect: { type: 'boolean' },
    normalized_data: { type: 'object' },
  },
  [
    'observation_id',
    'tenant_id',
    'connector_id',
    'subject_type',
    'subject_id',
    'observation_type',
    'occurred_at',
    'observed_at',
    'received_at',
    'sensitivity',
    'dedup_key',
    'normalized_data',
  ],
);

// ---------------------------------------------------------------------------
// §21.4 Node heartbeat
// ---------------------------------------------------------------------------

export const NODE_HEARTBEAT: JsonSchema = object(
  {
    message_id: ID,
    node_id: ID,
    sent_at: TIMESTAMP,
    occurred_at: TIMESTAMP,
    credential: { type: 'string', minLength: 16 },
    summary: object(
      {
        cpuPercent: { type: 'number', minimum: 0, maximum: 100 },
        memoryUsedBytes: { type: 'integer', minimum: 0 },
        memoryTotalBytes: { type: 'integer', minimum: 0 },
        diskUsedPercent: { type: 'number', minimum: 0, maximum: 100 },
        diskTotalBytes: { type: 'integer', minimum: 0 },
        diskAvailableBytes: { type: 'integer', minimum: 0 },
        loadAvg: array({ type: 'number' }, 1),
        runningTasks: { type: 'integer', minimum: 0 },
      },
      [],
    ),
    bufferedEvents: { type: 'integer', minimum: 0 },
    clockOffsetMs: { type: 'integer' },
  },
  ['node_id', 'credential', 'occurred_at'],
);

// ---------------------------------------------------------------------------
// §30.5 Region migration
// ---------------------------------------------------------------------------

export const MIGRATION_STAGES = [
  'requested',
  'validating',
  'snapshotting',
  'draining',
  'transferring',
  'restoring',
  'verifying',
  'cutover',
  'completed',
] as const;

export const MIGRATION_FAILURES = ['rolling_back', 'manual_recovery', 'cancelled'] as const;

export const REGION_MIGRATION: JsonSchema = object(
  {
    migration_id: ID,
    tenant_id: ID,
    region_id: ID,
    from_node_id: { type: ['string', 'null'] },
    to_node_id: ID,
    stage: { type: 'string', enum: [...MIGRATION_STAGES, ...MIGRATION_FAILURES] },
    plan: object(
      {
        maintenance_window: ID,
        data_plan: { type: 'string', minLength: 1 },
        snapshot_ref: { type: ['string', 'null'] },
        read_only_during_transfer: { type: 'boolean' },
      },
      ['maintenance_window', 'data_plan', 'read_only_during_transfer'],
    ),
    requested_by: ID,
    reason: { type: 'string', minLength: 1 },
    failure_reason: { type: ['string', 'null'] },
    requested_at: TIMESTAMP,
    completed_at: { type: ['string', 'null'] },
  },
  [
    'migration_id',
    'tenant_id',
    'region_id',
    'to_node_id',
    'stage',
    'plan',
    'requested_by',
    'reason',
    'requested_at',
  ],
);

// ---------------------------------------------------------------------------
// §25.2 / §24.3 World layout (separate from the projection, §37.8 last line)
// ---------------------------------------------------------------------------

export const WORLD_LAYOUT: JsonSchema = object(
  {
    tenant_id: ID,
    principal_id: ID,
    layout_version: { type: 'integer', minimum: 1 },
    regions: array(
      object(
        {
          region_id: ID,
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number', minimum: 1 },
          height: { type: 'number', minimum: 1 },
        },
        ['region_id', 'x', 'y'],
      ),
    ),
    viewport: object(
      {
        zoom: { type: 'number', minimum: 0.1, maximum: 4 },
        center_x: { type: 'number' },
        center_y: { type: 'number' },
      },
      ['zoom'],
    ),
    updated_at: TIMESTAMP,
  },
  ['tenant_id', 'principal_id', 'layout_version', 'regions'],
);

export const SCHEMAS = {
  EventEnvelope: EVENT_ENVELOPE,
  AgentDefinition: AGENT_DEFINITION,
  RegionBlueprint: REGION_BLUEPRINT,
  Capability: CAPABILITY,
  PresenceSession: PRESENCE_SESSION,
  Approval: APPROVAL,
  Verification: VERIFICATION,
  PolicyDecision: POLICY_DECISION,
  UIProjection: UI_PROJECTION,
  MemoryRecord: MEMORY_RECORD,
  Observation: OBSERVATION,
  NodeHeartbeat: NODE_HEARTBEAT,
  RegionMigration: REGION_MIGRATION,
  WorldLayout: WORLD_LAYOUT,
} as const;

export type SchemaName = keyof typeof SCHEMAS;
