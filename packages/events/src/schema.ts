/**
 * Core persistence schema (WH-SPEC-001 §18.2, §18.3, §40).
 *
 * Ground rules this file obeys, and why each one exists:
 *
 *  - Every business table carries `tenant_id` + `created_at`; mutable ones carry
 *    `updated_at` and a `version` for optimistic locking (§18.1).
 *  - Strongly-typed columns for anything the system branches on (status, risk, keys).
 *    JSONB is reserved for extensible payloads — never for state, permissions, foreign
 *    keys, or uniqueness (§40.1).
 *  - Money is integer minor units. Never float (§40.1).
 *  - Uniqueness that the invariants depend on is enforced by the database, not by
 *    application "check then insert" (§40.2, §40.3).
 *  - Deletion is soft/archival by default so a retired region never orphaned history
 *    (§18.4).
 *  - Unknown outcomes are a first-class state (`result_unknown`), never collapsed into
 *    `failed`, because an external side effect may already exist (§6.5).
 *
 * Naming: snake_case in SQL, camelCase in TS — the adapter maps between them.
 */

import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// Shared column helpers
// ---------------------------------------------------------------------------

/**
 * `created_at` / `updated_at` helpers.
 *
 * Both carry a SQL-level `DEFAULT now()`. Two reasons, both practical:
 *  - `now()` is the DATABASE clock, so rows written by different processes agree — a
 *    server and a worker with slightly skewed clocks cannot reorder the audit trail;
 *  - inserts do not have to remember these columns, and an insert that forgets them fails
 *    at compile time only if we make it required — which we do not, precisely because the
 *    database default is the correct value.
 */
const createdAt = () =>
  timestamp('created_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .default(sql`now()`);
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .default(sql`now()`);

/** Optimistic-lock counter (§18.1). Bumped by every state transition. */
const version = () => integer('version').notNull().default(1);

// ---------------------------------------------------------------------------
// Identity: tenants, users, principals, sessions (§18.2, §48.2)
// ---------------------------------------------------------------------------

export const tenants = pgTable(
  'tenants',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('tenants_slug_uq').on(t.slug),
    check('tenants_status_ck', sql`${t.status} in ('active','suspended','archived')`),
  ],
);

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    username: text('username').notNull(),
    /** Argon2id/bcrypt hash. Never the password itself (§23.3). */
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name').notNull(),
    role: text('role').notNull().default('owner'),
    secondFactorEnabled: boolean('second_factor_enabled').notNull().default(false),
    status: text('status').notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('users_tenant_username_uq').on(t.tenantId, t.username),
    index('users_tenant_idx').on(t.tenantId, t.status),
    check('users_role_ck', sql`${t.role} in ('owner','operator','observer')`),
  ],
);

/** Any authenticated subject: human user, agent, node or system service (§3.1). */
export const principals = pgTable(
  'principals',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    kind: text('kind').notNull(),
    /** user id / agent instance id / node id / system service name. */
    refId: text('ref_id').notNull(),
    displayName: text('display_name').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('principals_kind_ref_uq').on(t.tenantId, t.kind, t.refId),
    index('principals_tenant_idx').on(t.tenantId, t.kind),
    check('principals_kind_ck', sql`${t.kind} in ('user','agent','node','system')`),
  ],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    userId: text('user_id').notNull(),
    /** Server-side session token hash; the raw token never lands in the database. */
    tokenHash: text('token_hash').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    revocationReason: text('revocation_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('auth_sessions_token_uq').on(t.tokenHash),
    index('auth_sessions_user_idx').on(t.tenantId, t.userId, t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// Agents: definitions, versions, instances (§18.2, §8.1)
// ---------------------------------------------------------------------------

export const agentDefinitions = pgTable(
  'agent_definitions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    role: text('role').notNull(),
    status: text('status').notNull().default('draft'),
    /** Highest published definition version; instances pin a concrete version. */
    currentVersion: integer('current_version').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('agent_definitions_slug_uq').on(t.tenantId, t.slug),
    index('agent_definitions_tenant_idx').on(t.tenantId, t.status, t.role),
    check(
      'agent_definitions_role_ck',
      sql`${t.role} in ('general_manager','region_manager','worker','npc','observer','verifier','archivist','region_creator','optimizer')`,
    ),
    check(
      'agent_definitions_status_ck',
      sql`${t.status} in ('draft','active','paused','archived')`,
    ),
  ],
);

/**
 * Immutable published versions (§8.1: "AgentDefinition 的修改必须版本化; 正在运行的任务
 * 固定引用定义版本"). A running task must not see its role mutate mid-flight, so the
 * payload is copied in, never referenced from a mutable row.
 */
export const agentDefinitionVersions = pgTable(
  'agent_definition_versions',
  {
    agentDefinitionId: text('agent_definition_id').notNull(),
    versionNo: integer('version_no').notNull(),
    tenantId: text('tenant_id').notNull(),
    role: text('role').notNull(),
    /** Full AgentDefinition snapshot: model_policy, memory_policy, budget_policy, etc. */
    definition: jsonb('definition').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }).notNull(),
    publishedBy: text('published_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.agentDefinitionId, t.versionNo] }),
    index('agent_def_versions_tenant_idx').on(t.tenantId, t.agentDefinitionId),
  ],
);

export const agentInstances = pgTable(
  'agent_instances',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    agentDefinitionId: text('agent_definition_id').notNull(),
    /** Pinned definition version — the running identity cannot silently change. */
    definitionVersion: integer('definition_version').notNull(),
    status: text('status').notNull().default('idle'),
    currentTaskId: text('current_task_id'),
    currentRegionId: text('current_region_id'),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true, mode: 'date' }),
    /** Heartbeat proves liveness, not progress (§8.3) — so progress is tracked apart. */
    lastProgressAt: timestamp('last_progress_at', { withTimezone: true, mode: 'date' }),
    currentStep: text('current_step'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    index('agent_instances_tenant_idx').on(t.tenantId, t.status),
    index('agent_instances_def_idx').on(t.tenantId, t.agentDefinitionId),
    check(
      'agent_instances_status_ck',
      sql`${t.status} in ('draft','active','sleeping','activating','idle','queued','reasoning','waiting_tool','executing','verifying','waiting_approval','waiting_input','blocked','paused','failed','terminated','archived')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Models: providers, profiles, requests, usage ledger (§18.2, §9)
// ---------------------------------------------------------------------------

export const modelProviders = pgTable(
  'model_providers',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    kind: text('kind').notNull(),
    displayName: text('display_name').notNull(),
    /** `secret:<ref>` only — never the key itself (§4.7). */
    credentialRef: text('credential_ref'),
    baseUrl: text('base_url'),
    /** Declared capabilities: streaming, tools, structured output, max context, ... */
    capabilities: jsonb('capabilities')
      .notNull()
      .default(sql`'{}'::jsonb`),
    health: text('health').notNull().default('unknown'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('model_providers_slug_uq').on(t.tenantId, t.slug),
    check(
      'model_providers_health_ck',
      sql`${t.health} in ('unknown','healthy','degraded','unhealthy')`,
    ),
  ],
);

export const modelProfiles = pgTable(
  'model_profiles',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    /** Ordered provider preference, model list, limits, budgets (§9.2). */
    config: jsonb('config').notNull(),
    /** Highest data sensitivity this profile may process. Privacy beats cost (§9.2). */
    maxSensitivity: text('max_sensitivity').notNull().default('internal'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('model_profiles_slug_uq').on(t.tenantId, t.slug),
    check(
      'model_profiles_sensitivity_ck',
      sql`${t.maxSensitivity} in ('public','internal','private','sensitive','secret')`,
    ),
  ],
);

export const modelRequests = pgTable(
  'model_requests',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    providerId: text('provider_id').notNull(),
    model: text('model').notNull(),
    agentInstanceId: text('agent_instance_id'),
    taskId: text('task_id'),
    attemptId: text('attempt_id'),
    /** References to the assembled context, for "what did the model see" replay (§8.6). */
    contextRef: text('context_ref'),
    status: text('status').notNull().default('prepared'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /** Integer minor units; null when the provider does not return cost. */
    estimatedCostMinor: bigint('estimated_cost_minor', { mode: 'number' }),
    actualCostMinor: bigint('actual_cost_minor', { mode: 'number' }),
    errorCode: text('error_code'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    traceId: text('trace_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('model_requests_task_idx').on(t.tenantId, t.taskId),
    index('model_requests_provider_idx').on(t.tenantId, t.providerId, t.createdAt),
    check(
      'model_requests_status_ck',
      sql`${t.status} in ('prepared','running','streaming','succeeded','failed','cancelled','unknown')`,
    ),
  ],
);

/** Spend ledger. Append-only: usage rows are facts and are never rewritten (§9.6). */
export const usageLedger = pgTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    modelRequestId: text('model_request_id').notNull(),
    providerId: text('provider_id').notNull(),
    agentInstanceId: text('agent_instance_id'),
    taskId: text('task_id'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costMinor: bigint('cost_minor', { mode: 'number' }).notNull().default(0),
    currency: text('currency').notNull().default('USD'),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('usage_ledger_request_uq').on(t.modelRequestId),
    index('usage_ledger_task_idx').on(t.tenantId, t.taskId),
  ],
);

// ---------------------------------------------------------------------------
// Nodes: enrollment, capabilities, heartbeats (§18.2, §21)
// ---------------------------------------------------------------------------

export const nodes = pgTable(
  'nodes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    hostname: text('hostname').notNull(),
    os: text('os').notNull(),
    arch: text('arch').notNull(),
    agentVersion: text('agent_version').notNull(),
    status: text('status').notNull().default('enrolling'),
    /** Hashed enrolment/long-term token; never the raw value (§21.2). */
    credentialHash: text('credential_hash'),
    online: boolean('online').notNull().default(false),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true, mode: 'date' }),
    /** Reported clock offset so the centre can flag clock_suspect (§6.2). */
    clockOffsetMs: integer('clock_offset_ms'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('nodes_slug_uq').on(t.tenantId, t.slug),
    index('nodes_status_idx').on(t.tenantId, t.status),
    check(
      'nodes_status_ck',
      sql`${t.status} in ('enrolling','active','degraded','offline','recovering','revoked','quarantined')`,
    ),
  ],
);

export const nodeCapabilities = pgTable(
  'node_capabilities',
  {
    nodeId: text('node_id').notNull(),
    capabilityName: text('capability_name').notNull(),
    capabilityMajor: smallint('capability_major').notNull(),
    tenantId: text('tenant_id').notNull(),
    /** Declared constraints: allowed paths, services, max parallel, allow_shell (§21.3). */
    constraints: jsonb('constraints')
      .notNull()
      .default(sql`'{}'::jsonb`),
    reportedAt: timestamp('reported_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.capabilityName, t.capabilityMajor] })],
);

export const nodeHeartbeats = pgTable(
  'node_heartbeats',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    nodeId: text('node_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull(),
    /** Resource summary only — heartbeats must not carry sensitive bodies (§21.4). */
    summary: jsonb('summary')
      .notNull()
      .default(sql`'{}'::jsonb`),
    bufferedEvents: integer('buffered_events').notNull().default(0),
  },
  (t) => [index('node_heartbeats_node_time_idx').on(t.tenantId, t.nodeId, t.occurredAt)],
);

// ---------------------------------------------------------------------------
// Regions: catalogue, versions, deployments, capacity (§18.2, §19, §10)
// ---------------------------------------------------------------------------

export const regions = pgTable(
  'regions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    kind: text('kind').notNull(),
    /** desired vs actual are separate: a successful start is not permanent health (§10.1). */
    desiredState: text('desired_state').notNull().default('proposed'),
    actualState: text('actual_state').notNull().default('proposed'),
    currentVersion: integer('current_version').notNull().default(0),
    health: text('health').notNull().default('unknown'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('regions_slug_uq').on(t.tenantId, t.slug),
    index('regions_state_idx').on(t.tenantId, t.actualState),
    check('regions_kind_ck', sql`${t.kind} in ('device','service','virtual')`),
    check(
      'regions_state_ck',
      sql`${t.actualState} in ('proposed','designing','awaiting_approval','provisioning','testing','quarantined','ready','active','degraded','paused','draining','migrating','updating','rolling_back','retired','failed')`,
    ),
    check('regions_health_ck', sql`${t.health} in ('unknown','healthy','degraded','unhealthy')`),
  ],
);

export const regionVersions = pgTable(
  'region_versions',
  {
    regionId: text('region_id').notNull(),
    versionNo: integer('version_no').notNull(),
    tenantId: text('tenant_id').notNull(),
    /** Full Region Bundle snapshot + resolved capability/policy versions. */
    bundle: jsonb('bundle').notNull(),
    capabilityVersions: jsonb('capability_versions')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.regionId, t.versionNo] }),
    index('region_versions_tenant_idx').on(t.tenantId, t.regionId),
  ],
);

export const regionDeployments = pgTable(
  'region_deployments',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    regionId: text('region_id').notNull(),
    regionVersion: integer('region_version').notNull(),
    nodeId: text('node_id'),
    runtimeKind: text('runtime_kind').notNull(),
    status: text('status').notNull().default('pending'),
    /** Capacity declared by the blueprint (§10.4). */
    capacity: jsonb('capacity')
      .notNull()
      .default(sql`'{}'::jsonb`),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('region_deployments_region_idx').on(t.tenantId, t.regionId, t.status),
    check(
      'region_deployments_status_ck',
      sql`${t.status} in ('pending','provisioning','running','degraded','draining','stopped','failed')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Region migration (§30.5): a run, not a flag on the region
// ---------------------------------------------------------------------------

/**
 * One physical migration of a region between nodes.
 *
 * The stage list is the state machine from §30.5. A partial unique index allows at most one
 * non-terminal run per region, so two operators cannot race two migrations onto the same region.
 */
export const regionMigrations = pgTable(
  'region_migrations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    regionId: text('region_id').notNull(),
    fromNodeId: text('from_node_id'),
    toNodeId: text('to_node_id').notNull(),
    stage: text('stage').notNull().default('requested'),
    /** Maintenance window, data plan, snapshot reference, read-only policy (§30.5, §39.2). */
    plan: jsonb('plan').notNull(),
    requestedBy: text('requested_by').notNull(),
    reason: text('reason').notNull(),
    failureReason: text('failure_reason'),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    index('region_migrations_region_idx').on(t.tenantId, t.regionId, t.requestedAt),
    uniqueIndex('region_migrations_active_uq')
      .on(t.tenantId, t.regionId)
      .where(sql`${t.stage} not in ('completed','cancelled','manual_recovery')`),
    check(
      'region_migrations_stage_ck',
      sql`${t.stage} in ('requested','validating','snapshotting','draining','transferring','restoring','verifying','cutover','completed','rolling_back','manual_recovery','cancelled')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Capabilities + providers (§18.2, §11)
// ---------------------------------------------------------------------------

export const capabilities = pgTable(
  'capabilities',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    major: smallint('major').notNull(),
    description: text('description').notNull(),
    inputSchemaRef: text('input_schema_ref').notNull(),
    outputSchemaRef: text('output_schema_ref').notNull(),
    readOnly: boolean('read_only').notNull(),
    sideEffects: boolean('side_effects').notNull(),
    riskLevel: text('risk_level').notNull(),
    approval: text('approval').notNull().default('none'),
    /** shared | limited | exclusive | resource_exclusive (§10.5). */
    leaseMode: text('lease_mode').notNull().default('shared'),
    asyncExecution: boolean('async_execution').notNull().default(false),
    cancelSupported: boolean('cancel_supported').notNull().default(false),
    supportsResultQuery: boolean('supports_result_query').notNull().default(false),
    /** reconcile_before_retry | fail | query_then_retry (§11.3, §12.6). */
    unknownResultPolicy: text('unknown_result_policy').notNull().default('reconcile_before_retry'),
    maxSensitivity: text('max_sensitivity').notNull().default('internal'),
    timeoutSeconds: integer('timeout_seconds').notNull().default(60),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('capabilities_name_major_uq').on(t.tenantId, t.name, t.major),
    index('capabilities_risk_idx').on(t.tenantId, t.riskLevel),
    check('capabilities_risk_ck', sql`${t.riskLevel} in ('R0','R1','R2','R3','R4')`),
    check(
      'capabilities_approval_ck',
      sql`${t.approval} in ('none','policy','human_required','forbidden')`,
    ),
    check(
      'capabilities_lease_ck',
      sql`${t.leaseMode} in ('shared','limited','exclusive','resource_exclusive')`,
    ),
    check(
      'capabilities_unknown_ck',
      sql`${t.unknownResultPolicy} in ('reconcile_before_retry','fail','query_then_retry')`,
    ),
  ],
);

export const providers = pgTable(
  'providers',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    regionId: text('region_id').notNull(),
    displayName: text('display_name').notNull(),
    version: text('version').notNull(),
    health: text('health').notNull().default('unknown'),
    /** Immutable image digest or release checksum; `latest` is forbidden (§6.4). */
    artifactDigest: text('artifact_digest').notNull(),
    provenance: jsonb('provenance')
      .notNull()
      .default(sql`'{}'::jsonb`),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('providers_slug_uq').on(t.tenantId, t.slug),
    index('providers_region_idx').on(t.tenantId, t.regionId),
    check('providers_health_ck', sql`${t.health} in ('unknown','healthy','degraded','unhealthy')`),
  ],
);

export const providerCapabilities = pgTable(
  'provider_capabilities',
  {
    providerId: text('provider_id').notNull(),
    capabilityId: text('capability_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    /** Contract-test status and last verified digest (§45.9). */
    contractStatus: text('contract_status').notNull().default('unverified'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.providerId, t.capabilityId] }),
    check(
      'provider_caps_contract_ck',
      sql`${t.contractStatus} in ('unverified','passing','failing')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Presence sessions + tool leases (§18.2, §40.2)
// ---------------------------------------------------------------------------

export const presenceSessions = pgTable(
  'presence_sessions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    agentInstanceId: text('agent_instance_id').notNull(),
    taskId: text('task_id').notNull(),
    regionId: text('region_id').notNull(),
    purpose: text('purpose').notNull(),
    status: text('status').notNull().default('pending'),
    allowedCapabilities: jsonb('allowed_capabilities').notNull(),
    dataScope: jsonb('data_scope').notNull(),
    policyVersion: integer('policy_version').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
    revocationReason: text('revocation_reason'),
    remainingBudgetMinor: bigint('remaining_budget_minor', { mode: 'number' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    // Partial index for the "who is currently inside this region" query (§40.2).
    index('presence_sessions_active_idx')
      .on(t.tenantId, t.regionId, t.status)
      .where(sql`${t.status} = 'active'`),
    index('presence_sessions_task_idx').on(t.tenantId, t.taskId),
    check(
      'presence_sessions_status_ck',
      sql`${t.status} in ('pending','active','suspended','expired','closed','revoked')`,
    ),
  ],
);

export const toolLeases = pgTable(
  'tool_leases',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    presenceSessionId: text('presence_session_id').notNull(),
    taskAttemptId: text('task_attempt_id').notNull(),
    capabilityId: text('capability_id').notNull(),
    /** e.g. `node:{node}:service:{name}` — the thing actually locked (§10.5). */
    resourceKey: text('resource_key').notNull(),
    mode: text('mode').notNull(),
    /** Monotonic; the executor must present the current value (§10.5, §30.6). */
    fencingToken: bigint('fencing_token', { mode: 'number' }).notNull(),
    status: text('status').notNull().default('held'),
    acquiredAt: timestamp('acquired_at', { withTimezone: true, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastRenewedAt: timestamp('last_renewed_at', { withTimezone: true, mode: 'date' }),
    releasedAt: timestamp('released_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('tool_leases_resource_idx').on(t.tenantId, t.resourceKey, t.status),
    index('tool_leases_session_idx').on(t.tenantId, t.presenceSessionId),
    check(
      'tool_leases_mode_ck',
      sql`${t.mode} in ('shared','limited','exclusive','resource_exclusive')`,
    ),
    check(
      'tool_leases_status_ck',
      sql`${t.status} in ('held','releasing','released','expired','revoked')`,
    ),
  ],
);

/**
 * Exclusive-resource guarantee (§30.6 first invariant): at most one *effective* write
 * lease per (tenant, resource). Enforced by a partial unique index, so two concurrent
 * inserters cannot both win — the database decides, not application code (§40.2).
 */
export const exclusiveLeaseClaims = pgTable(
  'exclusive_lease_claims',
  {
    tenantId: text('tenant_id').notNull(),
    resourceKey: text('resource_key').notNull(),
    leaseId: text('lease_id').notNull(),
    fencingToken: bigint('fencing_token', { mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.resourceKey] }),
    uniqueIndex('exclusive_claims_lease_uq').on(t.leaseId),
  ],
);

// ---------------------------------------------------------------------------
// Tasks: specs, attempts, dependencies, inbox (§18.2, §12)
// ---------------------------------------------------------------------------

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    title: text('title').notNull(),
    goal: text('goal').notNull(),
    createdBy: text('created_by').notNull(),
    /** Full validated TaskSpec snapshot (§12.1). */
    spec: jsonb('spec').notNull(),
    status: text('status').notNull().default('draft'),
    /** At most the allowed scope; a region session may tighten it further (§12.1). */
    allowedRegions: jsonb('allowed_regions')
      .notNull()
      .default(sql`'[]'::jsonb`),
    allowedCapabilities: jsonb('allowed_capabilities')
      .notNull()
      .default(sql`'[]'::jsonb`),
    parentTaskId: text('parent_task_id'),
    priority: smallint('priority').notNull().default(0),
    /** Business idempotency key; unique inside its window (§12.5, §18.3). */
    idempotencyKey: text('idempotency_key'),
    idempotencyWindowSeconds: integer('idempotency_window_seconds'),
    budget: jsonb('budget')
      .notNull()
      .default(sql`'{}'::jsonb`),
    spentModelMinor: bigint('spent_model_minor', { mode: 'number' }).notNull().default(0),
    spentToolMinor: bigint('spent_tool_minor', { mode: 'number' }).notNull().default(0),
    /** Latest attempt; terminal states are never rewritten by a late attempt (§30.6). */
    currentAttemptId: text('current_attempt_id'),
    queuedAt: timestamp('queued_at', { withTimezone: true, mode: 'date' }),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    index('tasks_queue_idx').on(t.tenantId, t.status, t.priority, t.createdAt),
    index('tasks_parent_idx').on(t.tenantId, t.parentTaskId),
    index('tasks_idempotency_idx').on(t.tenantId, t.idempotencyKey),
    check(
      'tasks_status_ck',
      sql`${t.status} in ('draft','proposed','awaiting_approval','queued','dispatching','running','waiting_tool','waiting_input','verifying','retry_wait','blocked','succeeded','failed','cancel_requested','cancelled','partially_succeeded','result_unknown')`,
    ),
  ],
);

export const taskAttempts = pgTable(
  'task_attempts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    taskId: text('task_id').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    agentInstanceId: text('agent_instance_id'),
    status: text('status').notNull().default('running'),
    /** True when a later attempt already finished; late results must not overwrite (§30.6). */
    superseded: boolean('superseded').notNull().default(false),
    /** Structured result package (§13.1): evidence, side effects, artifacts, costs. */
    result: jsonb('result'),
    errorCode: text('error_code'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('task_attempts_no_uq').on(t.taskId, t.attemptNo),
    index('task_attempts_task_idx').on(t.tenantId, t.taskId),
    check(
      'task_attempts_status_ck',
      sql`${t.status} in ('running','succeeded','failed','cancelled','result_unknown','superseded')`,
    ),
  ],
);

export const taskDependencies = pgTable(
  'task_dependencies',
  {
    tenantId: text('tenant_id').notNull(),
    taskId: text('task_id').notNull(),
    dependsOnTaskId: text('depends_on_task_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.dependsOnTaskId] }),
    // A task may not depend on itself; cycles across rows are rejected at submission.
    check('task_deps_no_self_ck', sql`${t.taskId} <> ${t.dependsOnTaskId}`),
  ],
);

// ---------------------------------------------------------------------------
// Schedules: the world acting on its own (§8.4, §12.7)
// ---------------------------------------------------------------------------

/**
 * A schedule is a stored intention to create work at a time, not a timer in a process.
 *
 * It lives in the database for three reasons. A restart must not lose it. Two workers must
 * not both fire it. And "why did this task exist" must be answerable from the row that
 * created it — which the `schedule_id` on the task and the `last_task_id` here provide in
 * both directions.
 *
 * `decidesModelCall` still governs: a schedule produces a *task*, and a task is a
 * `task_assigned` trigger. Nothing here pokes an idle agent, so the "an idle agent must not
 * call a model because time passed" guarantee survives scheduling.
 */
export const schedules = pgTable(
  'schedules',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    /** What each firing asks for; becomes the task's goal verbatim. */
    goal: text('goal').notNull(),
    /** What "done" means for each firing; the task's completion criteria. */
    completionCriteria: jsonb('completion_criteria')
      .notNull()
      .default(sql`'[]'::jsonb`),
    allowedRegions: jsonb('allowed_regions')
      .notNull()
      .default(sql`'[]'::jsonb`),
    allowedCapabilities: jsonb('allowed_capabilities')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Five-field cron in `timezone`, or `null` when the schedule is interval-based. */
    cron: text('cron'),
    /** Minutes between firings when `cron` is null. */
    intervalMinutes: integer('interval_minutes'),
    /** IANA zone the cron is read in; the server's zone is never assumed (§22.4). */
    timezone: text('timezone').notNull().default('UTC'),
    /** When this row becomes eligible to fire; a schedule created for later stays quiet. */
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }),
    /** When it stops being eligible. Null means "until paused or exhausted". */
    endsAt: timestamp('ends_at', { withTimezone: true, mode: 'date' }),
    /** Ceiling per firing, in minor units. Null means the deployment default applies. */
    budgetMinor: integer('budget_minor'),
    /** Ceiling across one calendar day in `timezone`. Null means no daily ceiling. */
    dailyBudgetMinor: integer('daily_budget_minor'),
    /**
     * What to do when the previous firing's task is still unfinished.
     * `skip` (default) is the safe choice: a backlog must not become a burst.
     */
    overlapPolicy: text('overlap_policy').notNull().default('skip'),
    /** After a missed window, fire once (`catch_up_once`) or not at all (`none`, default). */
    catchUp: text('catch_up').notNull().default('none'),
    /** Random spread added to each firing, so a hundred schedules do not land on one tick. */
    jitterSeconds: integer('jitter_seconds').notNull().default(0),
    status: text('status').notNull().default('active'),
    /** Why it is paused. A paused schedule without a reason is indistinguishable from a bug. */
    pauseReason: text('pause_reason'),
    pausedAt: timestamp('paused_at', { withTimezone: true, mode: 'date' }),
    pausedBy: text('paused_by'),
    /** Firings still allowed; null means unlimited. Reaching zero ends the schedule. */
    remainingRuns: integer('remaining_runs'),
    /** The instant the next firing is due, jitter included. Null means "not scheduled". */
    nextRunAt: timestamp('next_run_at', { withTimezone: true, mode: 'date' }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'date' }),
    /** The task the last firing created; the audit trail from a firing back to its row. */
    lastTaskId: text('last_task_id'),
    /** Outcome of the last firing, including a refusal. */
    lastOutcome: text('last_outcome'),
    runCount: integer('run_count').notNull().default(0),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('schedules_slug_uq').on(t.tenantId, t.slug),
    // The worker reads exactly this: the soonest due row of an active schedule.
    index('schedules_due_idx').on(t.tenantId, t.status, t.nextRunAt),
    check('schedules_status_ck', sql`${t.status} in ('active','paused','ended')`),
    check('schedules_overlap_ck', sql`${t.overlapPolicy} in ('skip','queue_one','allow')`),
    check('schedules_catch_up_ck', sql`${t.catchUp} in ('none','catch_up_once')`),
    // Exactly one clock: a schedule with both or neither could never be evaluated.
    check(
      'schedules_clock_ck',
      sql`(${t.cron} is not null and ${t.intervalMinutes} is null)
          or (${t.cron} is null and ${t.intervalMinutes} is not null)`,
    ),
    check(
      'schedules_interval_ck',
      sql`${t.intervalMinutes} is null or ${t.intervalMinutes} between 1 and 10080`,
    ),
    check(
      'schedules_budget_ck',
      sql`(${t.budgetMinor} is null or ${t.budgetMinor} >= 0)
          and (${t.dailyBudgetMinor} is null or ${t.dailyBudgetMinor} >= 0)`,
    ),
    check('schedules_remaining_ck', sql`${t.remainingRuns} is null or ${t.remainingRuns} >= 0`),
    check('schedules_pause_ck', sql`${t.status} <> 'paused' or ${t.pauseReason} is not null`),
  ],
);

/** One row per firing attempt, so "what did this schedule do" is answerable without inference. */
export const scheduleRuns = pgTable(
  'schedule_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    scheduleId: text('schedule_id').notNull(),
    /** The due instant this run answers for; unique per schedule, which is what makes a firing idempotent. */
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'date' }).notNull(),
    firedAt: timestamp('fired_at', { withTimezone: true, mode: 'date' }).notNull(),
    outcome: text('outcome').notNull(),
    detail: text('detail'),
    taskId: text('task_id'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('schedule_runs_due_uq').on(t.scheduleId, t.dueAt),
    index('schedule_runs_schedule_idx').on(t.tenantId, t.scheduleId, t.firedAt),
    check(
      'schedule_runs_outcome_ck',
      sql`${t.outcome} in ('created','skipped_overlap','skipped_daily_budget','skipped_missed','skipped_no_region','refused','failed')`,
    ),
  ],
);

/** Messages to a running agent, classified as query/suggestion/change/control/new (§8.5). */
export const taskInbox = pgTable(
  'task_inbox',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    agentInstanceId: text('agent_instance_id').notNull(),
    taskId: text('task_id'),
    sessionId: text('session_id'),
    kind: text('kind').notNull(),
    body: jsonb('body').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('task_inbox_agent_idx').on(t.tenantId, t.agentInstanceId, t.claimedAt),
    check(
      'task_inbox_kind_ck',
      sql`${t.kind} in ('query','suggestion','change_request','control','new_task','assistant')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Approvals + policies (§18.2, §30.3, §40.3)
// ---------------------------------------------------------------------------

export const approvals = pgTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    taskId: text('task_id').notNull(),
    taskAttemptId: text('task_attempt_id').notNull(),
    capabilityName: text('capability_name').notNull(),
    risk: text('risk').notNull(),
    /** Binds the approval to exact parameters; any change invalidates it (§4.6). */
    proposalHash: text('proposal_hash').notNull(),
    preview: jsonb('preview').notNull(),
    policyVersion: integer('policy_version').notNull(),
    status: text('status').notNull().default('proposed'),
    requestedBy: text('requested_by').notNull(),
    decidedBy: text('decided_by'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    /** Set exactly once; a consumed approval can never be reused (§30.3). */
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    revokeReason: text('revoke_reason'),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    // At most one open approval per attempt (§40.3).
    uniqueIndex('approvals_single_open_per_attempt')
      .on(t.tenantId, t.taskAttemptId)
      .where(sql`${t.status} in ('proposed','previewed','awaiting_user','approved')`),
    index('approvals_status_idx').on(t.tenantId, t.status, t.expiresAt),
    check('approvals_risk_ck', sql`${t.risk} in ('R0','R1','R2','R3','R4')`),
    check(
      'approvals_status_ck',
      sql`${t.status} in ('proposed','previewed','awaiting_user','approved','rejected','expired','revoked','consumed')`,
    ),
  ],
);

export const policies = pgTable(
  'policies',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    kind: text('kind').notNull(),
    currentVersion: integer('current_version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [uniqueIndex('policies_slug_uq').on(t.tenantId, t.slug)],
);

/**
 * Policy *decisions* are audit facts (§37.7). Every allow/deny is recorded with the
 * policy version that produced it, so "why was this allowed then" is answerable.
 */
export const policyDecisions = pgTable(
  'policy_decisions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    principalId: text('principal_id').notNull(),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    context: jsonb('context')
      .notNull()
      .default(sql`'{}'::jsonb`),
    policyVersion: integer('policy_version').notNull(),
    decision: text('decision').notNull(),
    reason: text('reason').notNull(),
    traceId: text('trace_id'),
    durationMs: numeric('duration_ms', { precision: 10, scale: 3 }),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('policy_decisions_principal_idx').on(t.tenantId, t.principalId, t.occurredAt),
    check('policy_decisions_decision_ck', sql`${t.decision} in ('allow','deny')`),
  ],
);

// ---------------------------------------------------------------------------
// Event fact layer: events, outbox, offsets, checkpoints (§7.2–7.5, §40.5)
// ---------------------------------------------------------------------------

export const events = pgTable(
  'events',
  {
    /** Physical row id; equals the envelope's event_id. */
    eventId: text('event_id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    /**
     * Global commit order across all aggregates. `sequence` is per aggregate (§18.3), so it cannot
     * answer "is this snapshot newer than the one I hold?" — the projection's `as_of_sequence`
     * (§37.8) reads this column instead. Identity, so it is assigned by the database inside the
     * inserting transaction and never reused.
     */
    globalSeq: bigint('global_seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    eventType: text('event_type').notNull(),
    eventVersion: integer('event_version').notNull().default(1),
    specVersion: text('spec_version').notNull().default('1.0'),
    /** Aggregate identity + monotonic sequence (unique together, §18.3). */
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    sequence: bigint('sequence', { mode: 'number' }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceId: text('source_id').notNull(),
    nodeId: text('node_id'),
    subjectKind: text('subject_kind').notNull(),
    subjectId: text('subject_id').notNull(),
    principalId: text('principal_id'),
    agentInstanceId: text('agent_instance_id'),
    regionId: text('region_id'),
    presenceSessionId: text('presence_session_id'),
    taskId: text('task_id'),
    attemptId: text('attempt_id'),
    traceId: text('trace_id'),
    correlationId: text('correlation_id'),
    causationId: text('causation_id'),
    idempotencyKey: text('idempotency_key'),
    sensitivity: text('sensitivity').notNull().default('internal'),
    data: jsonb('data').notNull(),
    previousHash: text('previous_hash'),
    /** Hash chain over the aggregate (§23.8) — tamper-evident, not tamper-proof. */
    hash: text('hash'),
  },
  (t) => [
    // §18.3: aggregate sequence must be unique so a gap is detectable (§7.5).
    uniqueIndex('events_aggregate_seq_uq').on(t.aggregateType, t.aggregateId, t.sequence),
    index('events_tenant_type_time_idx').on(t.tenantId, t.eventType, t.occurredAt),
    index('events_tenant_aggregate_idx').on(t.tenantId, t.aggregateType, t.aggregateId, t.sequence),
    index('events_task_idx').on(t.tenantId, t.taskId),
    index('events_trace_idx').on(t.traceId),
    // Snapshot watermark: `select max(global_seq) ... where tenant_id = ?` on every projection.
    index('events_tenant_global_seq_idx').on(t.tenantId, t.globalSeq),
    check(
      'events_sensitivity_ck',
      sql`${t.sensitivity} in ('public','internal','private','sensitive','secret')`,
    ),
  ],
);

/**
 * Transactional outbox (§7.3): the business row and this row commit in ONE transaction,
 * then a publisher drains it. A publisher crash may duplicate — consumers dedupe by
 * `event_id` (§40.5).
 */
export const outbox = pgTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    eventId: text('event_id').notNull(),
    topic: text('topic').notNull(),
    /** Serialised envelope, frozen at commit time. */
    payload: jsonb('payload').notNull(),
    attempts: integer('attempts').notNull().default(0),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('outbox_event_uq').on(t.eventId),
    // Drain query: unpublished rows in commit order.
    index('outbox_pending_idx')
      .on(t.availableAt, t.createdAt)
      .where(sql`${t.publishedAt} is null`),
  ],
);

/**
 * Aggregate stream head: the authoritative last sequence + last hash per aggregate.
 *
 * Two load-bearing purposes:
 *  - `EventStore.append` takes `FOR UPDATE` on this row before allocating the next
 *    sequence, so concurrent writers to the same aggregate serialise (§7.5).
 *  - it stores the tail of the hash chain, so tamper detection needs one row, not a scan
 *    (§23.8).
 *
 * A missing row means "this aggregate has no events yet" — not an error.
 */
export const aggregateStreams = pgTable(
  'aggregate_streams',
  {
    tenantId: text('tenant_id').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    lastSequence: bigint('last_sequence', { mode: 'number' }).notNull().default(0),
    lastHash: text('last_hash'),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: 'aggregate_streams_pk',
      columns: [t.tenantId, t.aggregateType, t.aggregateId],
    }),
  ],
);

/**
 * Monotonic fencing-token counter, one row per tenant.
 *
 * Why a table instead of `max(fencing_token) + 1`: computing the max needs a lock on the
 * whole lease table and races under concurrency. A single upsert with `DO UPDATE SET
 * value = value + 1 RETURNING value` is atomic in one statement, and its row lock is held
 * only for the duration of that statement.
 *
 * The token must never repeat for a resource across time — that is the entire point of
 * fencing: a resurrected holder from an expired lease must be rejected (§10.5).
 */
export const fencingCounters = pgTable('fencing_counters', {
  tenantId: text('tenant_id').primaryKey(),
  value: bigint('value', { mode: 'number' }).notNull().default(0),
  updatedAt: updatedAt(),
});

/** Per-consumer dedupe + position (§7.3, §7.5). */
export const consumerOffsets = pgTable(
  'consumer_offsets',
  {
    tenantId: text('tenant_id').notNull(),
    consumerName: text('consumer_name').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    /** Highest contiguous sequence processed; gaps pause this aggregate (§7.5). */
    lastSequence: bigint('last_sequence', { mode: 'number' }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Explicit short name: PostgreSQL truncates identifiers to 63 bytes, and the default
    // generated name for this 4-column key lands at exactly that boundary. A truncated
    // name is not wrong today but collides with any future sibling, so name it here.
    primaryKey({
      name: 'consumer_offsets_pk',
      columns: [t.tenantId, t.consumerName, t.aggregateType, t.aggregateId],
    }),
  ],
);

/** Processed-message dedupe table: at-least-once delivery, exactly-once effect (§4.5). */
export const consumedEvents = pgTable(
  'consumed_events',
  {
    tenantId: text('tenant_id').notNull(),
    consumerName: text('consumer_name').notNull(),
    eventId: text('event_id').notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.consumerName, t.eventId] }),
    index('consumed_events_time_idx').on(t.consumedAt),
  ],
);

export const projections = pgTable(
  'projections',
  {
    tenantId: text('tenant_id').notNull(),
    projectionName: text('projection_name').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    asOfSequence: bigint('as_of_sequence', { mode: 'number' }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.projectionName, t.key] })],
);

export const projectionCheckpoints = pgTable(
  'projection_checkpoints',
  {
    tenantId: text('tenant_id').notNull(),
    projectionName: text('projection_name').notNull(),
    lastEventId: text('last_event_id'),
    lastSequence: bigint('last_sequence', { mode: 'number' }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.projectionName] })],
);

/**
 * Per-user world layout (§25.2, §37.8 last line).
 *
 * Layout is a visual preference, not world state: saving it must never move an agent, migrate a
 * region or touch the projection sequence. Keeping it in its own table is what makes that
 * separation structural rather than a comment.
 */
export const worldLayouts = pgTable(
  'world_layouts',
  {
    tenantId: text('tenant_id').notNull(),
    principalId: text('principal_id').notNull(),
    layoutVersion: integer('layout_version').notNull().default(1),
    regions: jsonb('regions')
      .notNull()
      .default(sql`'[]'::jsonb`),
    viewport: jsonb('viewport')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.principalId] })],
);

// ---------------------------------------------------------------------------
// Tools: operations and idempotency (§40.4)
// ---------------------------------------------------------------------------

export const toolOperations = pgTable(
  'tool_operations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    taskAttemptId: text('task_attempt_id').notNull(),
    capabilityId: text('capability_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    /** Normalised input hash: same key + different input = conflict (§12.5). */
    normalizedInputHash: text('normalized_input_hash').notNull(),
    /** Saved the moment it is known, so a crash can still reconcile (§11.5, §45.4). */
    providerOperationId: text('provider_operation_id'),
    status: text('status').notNull().default('requested'),
    resultArtifactId: text('result_artifact_id'),
    lastKnownState: jsonb('last_known_state'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('tool_operations_idem_uq').on(t.tenantId, t.capabilityId, t.idempotencyKey),
    index('tool_operations_attempt_idx').on(t.tenantId, t.taskAttemptId),
    check(
      'tool_operations_status_ck',
      sql`${t.status} in ('requested','validated','authorized','lease_pending','leased','dispatched','running','succeeded','failed','unknown','reconciling','verified','failed_verification','released','cancelled')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Observations + digital twins (§18.2, §14)
// ---------------------------------------------------------------------------

export const observations = pgTable(
  'observations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    nodeId: text('node_id'),
    connectorId: text('connector_id').notNull(),
    externalId: text('external_id'),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    observationType: text('observation_type').notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true, mode: 'date' }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull(),
    freshnessTtlSeconds: integer('freshness_ttl_seconds').notNull().default(300),
    confidence: numeric('confidence', { precision: 4, scale: 3 }).notNull().default('1.000'),
    sensitivity: text('sensitivity').notNull().default('internal'),
    rawArtifactRef: text('raw_artifact_ref'),
    normalizedData: jsonb('normalized_data').notNull(),
    qualityFlags: jsonb('quality_flags')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Dedupe: same source id must not create a second canonical observation (§14.4). */
    dedupKey: text('dedup_key').notNull(),
    clockSuspect: boolean('clock_suspect').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('observations_dedup_uq').on(t.tenantId, t.dedupKey),
    index('observations_subject_idx').on(t.tenantId, t.subjectId, t.observationType, t.occurredAt),
    check(
      'observations_sensitivity_ck',
      sql`${t.sensitivity} in ('public','internal','private','sensitive','secret')`,
    ),
  ],
);

/** Current known state per subject; keeps conflicts instead of overwriting (§14.4). */
export const digitalTwins = pgTable(
  'digital_twins',
  {
    tenantId: text('tenant_id').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    state: jsonb('state').notNull(),
    /** Competing sources are preserved here rather than collapsed (§14.4). */
    conflicts: jsonb('conflicts')
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceOnline: boolean('source_online').notNull().default(false),
    lastObservedAt: timestamp('last_observed_at', { withTimezone: true, mode: 'date' }).notNull(),
    freshnessTtlSeconds: integer('freshness_ttl_seconds').notNull().default(300),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.subjectType, t.subjectId] })],
);

export const actionCandidates = pgTable(
  'action_candidates',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    kind: text('kind').notNull(),
    /** Evidence, suggested target, risk, urgency (§14.6). */
    payload: jsonb('payload').notNull(),
    /** Same issue must update one candidate rather than spam duplicates (§14.6). */
    dedupKey: text('dedup_key').notNull(),
    status: text('status').notNull().default('open'),
    taskId: text('task_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('action_candidates_dedup_uq').on(t.tenantId, t.dedupKey),
    index('action_candidates_status_idx').on(t.tenantId, t.status),
    check(
      'action_candidates_status_ck',
      sql`${t.status} in ('open','converted','dismissed','expired')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Artifacts (§18.2, §15.3)
// ---------------------------------------------------------------------------

export const artifacts = pgTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    mediaType: text('media_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    /** Content hash for dedupe + integrity; dedupe never crosses a permission boundary. */
    contentHash: text('content_hash').notNull(),
    encryption: text('encryption'),
    storageProvider: text('storage_provider').notNull().default('local'),
    storageKey: text('storage_key').notNull(),
    createdBy: text('created_by').notNull(),
    sourceTaskId: text('source_task_id'),
    retentionPolicy: text('retention_policy').notNull().default('default'),
    sensitivity: text('sensitivity').notNull().default('internal'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    legalHold: boolean('legal_hold').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('artifacts_tenant_hash_idx').on(t.tenantId, t.contentHash),
    index('artifacts_task_idx').on(t.tenantId, t.sourceTaskId),
    check(
      'artifacts_sensitivity_ck',
      sql`${t.sensitivity} in ('public','internal','private','sensitive','secret')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Memory + knowledge (§18.2, §16, §17)
// ---------------------------------------------------------------------------

export const memories = pgTable(
  'memories',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    scope: text('scope').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    content: text('content').notNull(),
    contentStructured: jsonb('content_structured'),
    sourceRefs: jsonb('source_refs')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdBy: text('created_by').notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true, mode: 'date' }).notNull(),
    validTo: timestamp('valid_to', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    confidence: numeric('confidence', { precision: 4, scale: 3 }).notNull().default('0.900'),
    sensitivity: text('sensitivity').notNull().default('internal'),
    status: text('status').notNull().default('proposed'),
    currentVersion: integer('current_version').notNull().default(1),
    supersedes: text('supersedes'),
    /** Retrieval accelerator only — never the memory itself (§16.3). */
    embeddingRef: text('embedding_ref'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    index('memories_scope_idx').on(t.tenantId, t.scope, t.ownerId, t.status),
    index('memories_expiry_idx').on(t.tenantId, t.expiresAt),
    check(
      'memories_scope_ck',
      sql`${t.scope} in ('instance','task','agent','region','global','user')`,
    ),
    check('memories_kind_ck', sql`${t.kind} in ('working','episodic','semantic','procedural')`),
    check(
      'memories_status_ck',
      sql`${t.status} in ('proposed','active','superseded','expired','deleted')`,
    ),
    check(
      'memories_sensitivity_ck',
      sql`${t.sensitivity} in ('public','internal','private','sensitive','secret')`,
    ),
  ],
);

export const memoryVersions = pgTable(
  'memory_versions',
  {
    memoryId: text('memory_id').notNull(),
    versionNo: integer('version_no').notNull(),
    tenantId: text('tenant_id').notNull(),
    content: text('content').notNull(),
    contentStructured: jsonb('content_structured'),
    sourceRefs: jsonb('source_refs')
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text('status').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.memoryId, t.versionNo] })],
);

export const knowledgeItems = pgTable(
  'knowledge_items',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    /** Provenance is mandatory: an unverified guess is not knowledge (§17.1). */
    sourceRefs: jsonb('source_refs')
      .notNull()
      .default(sql`'[]'::jsonb`),
    scope: jsonb('scope')
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text('status').notNull().default('draft'),
    currentVersion: integer('current_version').notNull().default(1),
    /** Set when an upstream provider upgrade may have invalidated the content (§17.3). */
    reviewDueAt: timestamp('review_due_at', { withTimezone: true, mode: 'date' }),
    staleReason: text('stale_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('knowledge_slug_uq').on(t.tenantId, t.slug),
    check(
      'knowledge_status_ck',
      sql`${t.status} in ('draft','in_review','published','expired','withdrawn','needs_review')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Verification (§18.2, §13)
// ---------------------------------------------------------------------------

export const verifications = pgTable(
  'verifications',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    taskId: text('task_id').notNull(),
    taskAttemptId: text('task_attempt_id').notNull(),
    verifierPrincipalId: text('verifier_principal_id').notNull(),
    criteriaVersion: integer('criteria_version').notNull(),
    /** Structured check items + evidence refs; prose alone is not a verdict (§37.6). */
    checks: jsonb('checks').notNull(),
    evidenceRefs: jsonb('evidence_refs')
      .notNull()
      .default(sql`'[]'::jsonb`),
    conclusion: text('conclusion').notNull().default('pending'),
    failureReason: text('failure_reason'),
    reverifyOf: text('reverify_of'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('verifications_task_idx').on(t.tenantId, t.taskId),
    check(
      'verifications_conclusion_ck',
      sql`${t.conclusion} in ('pending','passed','failed','inconclusive','not_required')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Secrets metadata (§18.2, §23) — metadata only, never material
// ---------------------------------------------------------------------------

export const secretsMetadata = pgTable(
  'secrets_metadata',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    providerKind: text('provider_kind').notNull(),
    /** Pointer into the vault; the material is never in this database (§4.7). */
    vaultRef: text('vault_ref').notNull(),
    scopes: jsonb('scopes')
      .notNull()
      .default(sql`'[]'::jsonb`),
    rotatedAt: timestamp('rotated_at', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    /** Revoked secrets keep their metadata row for audit; the material is destroyed (§23.8). */
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [uniqueIndex('secrets_metadata_name_uq').on(t.tenantId, t.name)],
);

export const secretGrants = pgTable(
  'secret_grants',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    secretId: text('secret_id').notNull(),
    taskId: text('task_id').notNull(),
    attemptId: text('attempt_id'),
    capabilityName: text('capability_name').notNull(),
    /** §23.2: a grant names the service it may be used against, not just the capability. */
    targetService: text('target_service').notNull(),
    nodeId: text('node_id'),
    /** Usage is bounded in count and time, not just by scope (§23.2). */
    maxUses: integer('max_uses').notNull().default(1),
    usedCount: integer('used_count').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('secret_grants_task_idx').on(t.tenantId, t.taskId),
    index('secret_grants_expiry_idx').on(t.tenantId, t.expiresAt),
    // §23.2: usage is bounded in count, not only in time.
    check('secret_grants_uses_ck', sql`${t.usedCount} >= 0 and ${t.usedCount} <= ${t.maxUses}`),
  ],
);

// ---------------------------------------------------------------------------
// User control: notifications, interventions, audit alerts (§18.2, §38.6)
// ---------------------------------------------------------------------------

export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    recipientPrincipalId: text('recipient_principal_id').notNull(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [index('notifications_recipient_idx').on(t.tenantId, t.recipientPrincipalId, t.readAt)],
);

/**
 * Quiet hours per recipient (§22.4, §49 approval-communication).
 *
 * One row per (tenant, recipient) rather than a column on the notification: a message sent during
 * quiet hours must still be *stored* and marked suppressed, so the fact that it existed is not
 * lost, while nothing is delivered. The hours are local to `timezone`, which is why the zone is
 * part of the row — the server's zone is never assumed.
 */
export const quietHours = pgTable(
  'quiet_hours',
  {
    tenantId: text('tenant_id').notNull(),
    recipientPrincipalId: text('recipient_principal_id').notNull(),
    /** Local hour [start, end); both null means no quiet hours at all. */
    startHour: integer('start_hour'),
    endHour: integer('end_hour'),
    timezone: text('timezone').notNull().default('UTC'),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.recipientPrincipalId] }),
    check(
      'quiet_hours_range_ck',
      sql`(${t.startHour} is null and ${t.endHour} is null)
          or (${t.startHour} between 0 and 23 and ${t.endHour} between 0 and 23)`,
    ),
  ],
);

/**
 * A request to replay a task or an event range (§15.2).
 *
 * The row is the request, not the result: replaying is an expensive, possibly side-effecting act
 * that a separate runner performs. Storing the request with its scope and the reference it reads
 * from is what makes "was this already replayed" answerable, and what stops a retried model call
 * from creating a second replay for the same range.
 */
export const replayRequests = pgTable(
  'replay_requests',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    /** `task` or `events`; a replay names exactly one of them. */
    scope: text('scope').notNull(),
    taskId: text('task_id'),
    fromGlobalSeq: bigint('from_global_seq', { mode: 'number' }),
    toGlobalSeq: bigint('to_global_seq', { mode: 'number' }),
    /** What the replay is being compared against, so the comparison has a target. */
    reference: text('reference'),
    reason: text('reason'),
    status: text('status').notNull().default('requested'),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('replay_requests_task_idx').on(t.tenantId, t.taskId),
    check('replay_requests_scope_ck', sql`${t.scope} in ('task','events')`),
    check(
      'replay_requests_status_ck',
      sql`${t.status} in ('requested','running','completed','failed')`,
    ),
    check(
      'replay_requests_target_ck',
      sql`(${t.scope} = 'task' and ${t.taskId} is not null)
          or (${t.scope} = 'events' and ${t.fromGlobalSeq} is not null and ${t.toGlobalSeq} is not null
              and ${t.toGlobalSeq} >= ${t.fromGlobalSeq})`,
    ),
  ],
);

/**
 * A recorded regression-test run against an optimisation proposal (§49.18).
 *
 * The row records a verdict, not an execution: the region states which test it replayed and what
 * came back. That is deliberate — a region that could mark its own change "passing" without the
 * runner having run anything would make the anti-recurrence requirement decorative.
 */
export const regressionRuns = pgTable(
  'regression_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    proposalId: text('proposal_id').notNull(),
    testName: text('test_name').notNull(),
    verdict: text('verdict').notNull(),
    detail: text('detail'),
    /** The samples this run replayed; a verdict without samples proves nothing. */
    sampleTaskIds: jsonb('sample_task_ids')
      .notNull()
      .default(sql`'[]'::jsonb`),
    recordedBy: text('recorded_by').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('regression_runs_proposal_idx').on(t.tenantId, t.proposalId, t.recordedAt),
    check('regression_runs_verdict_ck', sql`${t.verdict} in ('pass','fail','inconclusive')`),
  ],
);

/** Every user intervention is auditable, including a global stop (§47.10). */
export const userInterventions = pgTable(
  'user_interventions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    principalId: text('principal_id').notNull(),
    kind: text('kind').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    reason: text('reason'),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('user_interventions_kind_idx').on(t.tenantId, t.kind, t.occurredAt),
    check(
      'user_interventions_kind_ck',
      // §38.6 requires node revocation to be a DISTINCT control event, not folded into a generic
      // "user updated": a revocation is a high-impact security action. The resume variants exist
      // for symmetry so an operator action never has to be recorded under the wrong name.
      sql`${t.kind} in ('global_stop','global_resume','region_pause','region_resume','agent_pause','agent_resume','task_cancel','session_revoke','node_revoke','secret_rotate','layout_change','feedback')`,
    ),
  ],
);

/**
 * Global stop flag (§4.10, §47.10). One row per tenant; readers treat a missing row as * "not stopped". A stop is data, not a cached boolean, so a restart cannot lose it.
 */
export const globalControls = pgTable('global_controls', {
  tenantId: text('tenant_id').primaryKey(),
  stopped: boolean('stopped').notNull().default(false),
  stoppedAt: timestamp('stopped_at', { withTimezone: true, mode: 'date' }),
  stoppedBy: text('stopped_by'),
  reason: text('reason'),
  updatedAt: updatedAt(),
  version: version(),
});

export const auditAlerts = pgTable(
  'audit_alerts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    severity: text('severity').notNull(),
    category: text('category').notNull(),
    summary: text('summary').notNull(),
    evidenceRef: text('evidence_ref'),
    /** Only the user may close an alert; a reviewed agent must not self-clear (§33.3). */
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true, mode: 'date' }),
    acknowledgedBy: text('acknowledged_by'),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_alerts_open_idx')
      .on(t.tenantId, t.severity)
      .where(sql`${t.acknowledgedAt} is null`),
    check('audit_alerts_severity_ck', sql`${t.severity} in ('info','warning','critical')`),
  ],
);

// ---------------------------------------------------------------------------
// Information regions: news, project discovery, review & optimisation (§22, §13.4)
// ---------------------------------------------------------------------------

export const newsSources = pgTable(
  'news_sources',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    /** Topics the user configured; a source with no topics feeds every digest. */
    topics: jsonb('topics')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Delivery is scheduled in the user's timezone, not the server's (§22.4). */
    timezone: text('timezone').notNull().default('UTC'),
    cadenceMinutes: integer('cadence_minutes').notNull().default(60),
    /** Local hours [start, end) during which nothing is delivered. Null means no quiet hours. */
    quietHoursStart: integer('quiet_hours_start'),
    quietHoursEnd: integer('quiet_hours_end'),
    active: boolean('active').notNull().default(true),
    /** Connector cursor: backfill after a failure must not re-fetch from zero (§22.4). */
    cursor: text('cursor'),
    lastFetchedAt: timestamp('last_fetched_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('news_sources_url_uq').on(t.tenantId, t.url),
    check(
      'news_sources_quiet_ck',
      sql`(${t.quietHoursStart} is null and ${t.quietHoursEnd} is null)
          or (${t.quietHoursStart} between 0 and 23 and ${t.quietHoursEnd} between 0 and 23)`,
    ),
    check('news_sources_cadence_ck', sql`${t.cadenceMinutes} between 5 and 1440`),
  ],
);

export const newsItems = pgTable(
  'news_items',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    sourceId: text('source_id').notNull(),
    url: text('url').notNull(),
    /** URL after removing tracking parameters and fragments — the dedupe key's main input. */
    canonicalUrl: text('canonical_url').notNull(),
    title: text('title').notNull(),
    excerpt: text('excerpt'),
    author: text('author'),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'date' }).notNull(),
    topics: jsonb('topics')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Hash of the body text; identical bodies from different URLs collapse (§22.4). */
    contentHash: text('content_hash').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    /** The connector says the item is opinion/analysis; the digest keeps those apart. */
    isOpinion: boolean('is_opinion').notNull().default(false),
    /** Set when the item was included in a delivered digest. */
    notifiedAt: timestamp('notified_at', { withTimezone: true, mode: 'date' }),
    /** Reference into the artifact store for the extracted body (never inline text). */
    artifactId: text('artifact_id'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('news_items_source_url_uq').on(t.tenantId, t.sourceId, t.canonicalUrl),
    index('news_items_dedupe_idx').on(t.tenantId, t.dedupeKey),
    index('news_items_recent_idx').on(t.tenantId, t.publishedAt),
  ],
);

export const newsDigests = pgTable(
  'news_digests',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    /** Local calendar date, so a catch-up run does not create two digests for one day. */
    digestDate: text('digest_date').notNull(),
    timezone: text('timezone').notNull(),
    facts: jsonb('facts')
      .notNull()
      .default(sql`'[]'::jsonb`),
    opinions: jsonb('opinions')
      .notNull()
      .default(sql`'[]'::jsonb`),
    itemIds: jsonb('item_ids')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('news_digests_day_uq').on(t.tenantId, t.digestDate, t.timezone)],
);

export const discoveryQueries = pgTable(
  'discovery_queries',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    goal: text('goal').notNull(),
    topics: jsonb('topics')
      .notNull()
      .default(sql`'[]'::jsonb`),
    techStack: jsonb('tech_stack')
      .notNull()
      .default(sql`'[]'::jsonb`),
    deployment: text('deployment').notNull().default('server'),
    resourceLimit: text('resource_limit').notNull().default('lightweight'),
    licensePreference: jsonb('license_preference')
      .notNull()
      .default(sql`'[]'::jsonb`),
    exclusions: jsonb('exclusions')
      .notNull()
      .default(sql`'[]'::jsonb`),
    sources: jsonb('sources')
      .notNull()
      .default(sql`'["github"]'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('discovery_queries_tenant_idx').on(t.tenantId, t.createdAt)],
);

export const discoverySearchRuns = pgTable(
  'discovery_search_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    queryId: text('query_id').notNull(),
    sources: jsonb('sources')
      .notNull()
      .default(sql`'[]'::jsonb`),
    hitCount: integer('hit_count').notNull().default(0),
    failures: jsonb('failures')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [index('discovery_search_runs_query_idx').on(t.tenantId, t.queryId, t.createdAt)],
);

export const discoveryCandidates = pgTable(
  'discovery_candidates',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    queryId: text('query_id').notNull(),
    name: text('name').notNull(),
    repoUrl: text('repo_url').notNull(),
    canonicalRepoUrl: text('canonical_repo_url').notNull(),
    sourceEvidence: jsonb('source_evidence')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('discovery_candidates_query_repo_uq').on(t.tenantId, t.queryId, t.canonicalRepoUrl),
  ],
);

export const dataDeletionRequests = pgTable(
  'data_deletion_requests',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    targetUserId: text('target_user_id').notNull(),
    requestedBy: text('requested_by').notNull(),
    decidedBy: text('decided_by'),
    scopeHash: text('scope_hash').notNull(),
    status: text('status').notNull().default('awaiting_confirmation'),
    preview: jsonb('preview').notNull(),
    result: jsonb('result'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('data_deletion_requests_tenant_idx').on(t.tenantId, t.targetUserId, t.createdAt),
    check(
      'data_deletion_requests_status_ck',
      sql`${t.status} in ('awaiting_confirmation','completed','rejected','expired')`,
    ),
  ],
);

export const dataTransfers = pgTable(
  'data_transfers',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    artifactId: text('artifact_id').notNull(),
    fromRegionId: text('from_region_id').notNull(),
    toRegionId: text('to_region_id').notNull(),
    purpose: text('purpose').notNull(),
    sensitivity: text('sensitivity').notNull(),
    dataHash: text('data_hash').notNull(),
    retention: text('retention').notNull(),
    status: text('status').notNull().default('awaiting_user'),
    requestedBy: text('requested_by').notNull(),
    approvedBy: text('approved_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('data_transfers_tenant_idx').on(t.tenantId, t.artifactId, t.createdAt),
    check(
      'data_transfers_status_ck',
      sql`${t.status} in ('awaiting_user','approved','completed','rejected')`,
    ),
  ],
);

export const replicaSpecs = pgTable(
  'replica_specs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    proposalId: text('proposal_id'),
    name: text('name').notNull(),
    goal: text('goal').notNull(),
    capability: text('capability').notNull(),
    inputs: jsonb('inputs')
      .notNull()
      .default(sql`'{}'::jsonb`),
    outputs: jsonb('outputs')
      .notNull()
      .default(sql`'{}'::jsonb`),
    nonGoals: jsonb('non_goals')
      .notNull()
      .default(sql`'[]'::jsonb`),
    compatibility: jsonb('compatibility')
      .notNull()
      .default(sql`'[]'::jsonb`),
    resourceLimits: jsonb('resource_limits')
      .notNull()
      .default(sql`'{}'::jsonb`),
    dataBoundary: text('data_boundary').notNull(),
    licenseReview: jsonb('license_review')
      .notNull()
      .default(sql`'{}'::jsonb`),
    acceptance: jsonb('acceptance')
      .notNull()
      .default(sql`'[]'::jsonb`),
    necessityEvidence: jsonb('necessity_evidence')
      .notNull()
      .default(sql`'[]'::jsonb`),
    specHash: text('spec_hash').notNull(),
    status: text('status').notNull().default('draft'),
    createdBy: text('created_by').notNull(),
    approvedBy: text('approved_by'),
    canaryPercent: integer('canary_percent').notNull().default(0),
    rollback: jsonb('rollback')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('replica_specs_tenant_idx').on(t.tenantId, t.createdAt),
    check(
      'replica_specs_status_ck',
      sql`${t.status} in ('draft','reviewed','sandboxed','compared','verified','approved','canary','rolled_back')`,
    ),
    check('replica_specs_canary_ck', sql`${t.canaryPercent} between 0 and 100`),
  ],
);

export const replicaReports = pgTable(
  'replica_reports',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    specId: text('spec_id').notNull(),
    kind: text('kind').notNull(),
    report: jsonb('report')
      .notNull()
      .default(sql`'{}'::jsonb`),
    reportHash: text('report_hash').notNull(),
    actorId: text('actor_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('replica_reports_spec_idx').on(t.tenantId, t.specId, t.createdAt)],
);

export const projectProposals = pgTable(
  'project_proposals',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    queryId: text('query_id'),
    requirementVersion: text('requirement_version').notNull().default('legacy-v1'),
    weightVersion: text('weight_version').notNull().default('discovery-v1'),
    name: text('name').notNull(),
    /** The real repository address. A proposal without one is not a proposal (§22.3). */
    repoUrl: text('repo_url').notNull(),
    version: text('version'),
    license: text('license'),
    summary: text('summary').notNull(),
    /** Weighted score 0..100 with per-dimension evidence, never a free-floating number. */
    score: integer('score').notNull(),
    dimensions: jsonb('dimensions')
      .notNull()
      .default(sql`'{}'::jsonb`),
    evidence: jsonb('evidence')
      .notNull()
      .default(sql`'[]'::jsonb`),
    risks: jsonb('risks')
      .notNull()
      .default(sql`'[]'::jsonb`),
    capabilities: jsonb('capabilities')
      .notNull()
      .default(sql`'[]'::jsonb`),
    effortEstimate: text('effort_estimate'),
    alternatives: jsonb('alternatives')
      .notNull()
      .default(sql`'[]'::jsonb`),
    unknowns: jsonb('unknowns')
      .notNull()
      .default(sql`'[]'::jsonb`),
    matchDetails: jsonb('match_details')
      .notNull()
      .default(sql`'[]'::jsonb`),
    recommendation: text('recommendation').notNull().default('needs_adapter'),
    replicaRecommendation: text('replica_recommendation'),
    status: text('status').notNull().default('proposed'),
    /** Set when the user approves and the idea moves to the region-creator (§22.3). */
    convertedTaskId: text('converted_task_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('project_proposals_status_idx').on(t.tenantId, t.status),
    check('project_proposals_score_ck', sql`${t.score} between 0 and 100`),
    check(
      'project_proposals_recommendation_ck',
      sql`${t.recommendation} in ('direct','needs_adapter','partial','replica')`,
    ),
    check(
      'project_proposals_status_ck',
      sql`${t.status} in ('proposed','approved','rejected','converted')`,
    ),
  ],
);

export const feedback = pgTable(
  'feedback',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    taskId: text('task_id').notNull(),
    attemptId: text('attempt_id'),
    agentInstanceId: text('agent_instance_id'),
    regionId: text('region_id'),
    kind: text('kind').notNull(),
    note: text('note').notNull(),
    /** Feedback is a user action; an agent must not file it on its own behalf (§13.4). */
    createdBy: text('created_by').notNull(),
    /** Set once an optimisation proposal claims this sample. */
    proposalId: text('proposal_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('feedback_task_idx').on(t.tenantId, t.taskId),
    index('feedback_open_idx')
      .on(t.tenantId, t.createdAt)
      .where(sql`${t.proposalId} is null`),
    check(
      'feedback_kind_ck',
      sql`${t.kind} in ('incorrect','slow','too_expensive','unsafe','missing_evidence','other')`,
    ),
  ],
);

export const optimizationProposals = pgTable(
  'optimization_proposals',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    /** What kind of change this is; a proposal cannot do two unrelated things. */
    area: text('area').notNull(),
    title: text('title').notNull(),
    rootCause: text('root_cause').notNull(),
    summary: text('summary').notNull(),
    /** Sample task ids and the metric snapshot that motivated the change. */
    evidence: jsonb('evidence')
      .notNull()
      .default(sql`'{}'::jsonb`),
    proposedChange: jsonb('proposed_change')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** The test that must fail before the change and pass after it (§49.18). */
    regressionTest: jsonb('regression_test')
      .notNull()
      .default(sql`'{}'::jsonb`),
    rollback: jsonb('rollback')
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text('status').notNull().default('draft'),
    /** Who raised it. Approval must come from a different principal (§49.18). */
    raisedBy: text('raised_by'),
    /** Canary percentage: 0 means not deployed, 100 means fully applied. */
    canaryPercent: integer('canary_percent').notNull().default(0),
    approvedBy: text('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'date' }),
    rolledBackAt: timestamp('rolled_back_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('optimization_proposals_status_idx').on(t.tenantId, t.status),
    check(
      'optimization_proposals_area_ck',
      sql`${t.area} in ('prompt','routing','capacity','knowledge','verifier','adapter')`,
    ),
    check(
      'optimization_proposals_cause_ck',
      sql`${t.rootCause} in ('data','task_understanding','prompt','model_routing','tool_defect',
        'knowledge_stale','verification_missing','capacity')`,
    ),
    check(
      'optimization_proposals_status_ck',
      sql`${t.status} in ('draft','proposed','approved','canary','applied','rolled_back','rejected')`,
    ),
    check('optimization_proposals_canary_ck', sql`${t.canaryPercent} between 0 and 100`),
  ],
);

// ---------------------------------------------------------------------------
// Region creation: blueprints, generated packages, sandbox runs (§22.1, §22.2)
// ---------------------------------------------------------------------------

export const regionBlueprints = pgTable(
  'region_blueprints',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    purpose: text('purpose').notNull(),
    regionKind: text('region_kind').notNull(),
    /** Version of the blueprint, not of the region it will become. */
    blueprintVersion: integer('blueprint_version').notNull().default(1),
    providerCandidates: jsonb('provider_candidates')
      .notNull()
      .default(sql`'[]'::jsonb`),
    dataInputs: jsonb('data_inputs')
      .notNull()
      .default(sql`'[]'::jsonb`),
    capabilities: jsonb('capabilities')
      .notNull()
      .default(sql`'[]'::jsonb`),
    roles: jsonb('roles')
      .notNull()
      .default(sql`'[]'::jsonb`),
    memoryScopes: jsonb('memory_scopes')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /**
     * The governance sections required by §37.2. Stored separately from the creator's convenient
     * fields (dataInputs/memoryScopes) because a blueprint can tighten them beyond those inputs;
     * a missing section is a validation error, not a silent default at read time.
     */
    runtimeRequirements: jsonb('runtime_requirements')
      .notNull()
      .default(sql`'{}'::jsonb`),
    dataPolicy: jsonb('data_policy')
      .notNull()
      .default(sql`'{}'::jsonb`),
    memoryPolicy: jsonb('memory_policy')
      .notNull()
      .default(sql`'{}'::jsonb`),
    securityPolicy: jsonb('security_policy')
      .notNull()
      .default(sql`'{}'::jsonb`),
    testPlan: jsonb('test_plan')
      .notNull()
      .default(sql`'{}'::jsonb`),
    lifecyclePolicy: jsonb('lifecycle_policy')
      .notNull()
      .default(sql`'{}'::jsonb`),
    approvalPolicy: jsonb('approval_policy')
      .notNull()
      .default(sql`'{}'::jsonb`),
    capacity: jsonb('capacity')
      .notNull()
      .default(sql`'{}'::jsonb`),
    nodes: jsonb('nodes')
      .notNull()
      .default(sql`'[]'::jsonb`),
    budget: jsonb('budget')
      .notNull()
      .default(sql`'{}'::jsonb`),
    events: jsonb('events')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Declarative UI description — validated against an allow-list (§35.11). */
    uiSpec: jsonb('ui_spec')
      .notNull()
      .default(sql`'{}'::jsonb`),
    tests: jsonb('tests')
      .notNull()
      .default(sql`'[]'::jsonb`),
    rolloutPlan: jsonb('rollout_plan')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** How this region is shut down and its data handled. Required before activation. */
    exitPlan: jsonb('exit_plan')
      .notNull()
      .default(sql`'{}'::jsonb`),
    risks: jsonb('risks')
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text('status').notNull().default('draft'),
    /** Set when the blueprint was created from a project proposal (§22.3 handoff). */
    sourceProposalId: text('source_proposal_id'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('region_blueprints_slug_uq').on(t.tenantId, t.slug),
    index('region_blueprints_status_idx').on(t.tenantId, t.status),
    check(
      'region_blueprints_status_ck',
      sql`${t.status} in ('draft','proposed','approved','packaged','tested','canary','active','retired','rejected')`,
    ),
  ],
);

export const regionPackages = pgTable(
  'region_packages',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    blueprintId: text('blueprint_id').notNull(),
    version: text('version').notNull(),
    /** The generated manifest: capabilities, adapters, UI and tests, all declarative. */
    manifest: jsonb('manifest').notNull(),
    /** sha256 of the canonical manifest — the thing a sandbox run reports against. */
    digest: text('digest').notNull(),
    status: text('status').notNull().default('built'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('region_packages_digest_uq').on(t.tenantId, t.digest),
    index('region_packages_blueprint_idx').on(t.tenantId, t.blueprintId),
    check('region_packages_status_ck', sql`${t.status} in ('built','rejected','sandboxed')`),
  ],
);

export const sandboxRuns = pgTable(
  'sandbox_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    packageId: text('package_id').notNull(),
    status: text('status').notNull(),
    contractResults: jsonb('contract_results')
      .notNull()
      .default(sql`'[]'::jsonb`),
    faultResults: jsonb('fault_results')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** What was cleaned up, and what could not be. A failed cleanup is reported, not hidden. */
    cleanup: jsonb('cleanup')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Proof the run held no production secret: the grant ids it could see (expected empty). */
    productionGrants: jsonb('production_grants')
      .notNull()
      .default(sql`'[]'::jsonb`),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('sandbox_runs_package_idx').on(t.tenantId, t.packageId),
    check('sandbox_runs_status_ck', sql`${t.status} in ('running','passed','failed')`),
  ],
);

// ---------------------------------------------------------------------------
// Devices (§35.12): app and ADB channels, each data source authorised on its own
// ---------------------------------------------------------------------------

export const devices = pgTable(
  'devices',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    platform: text('platform').notNull(),
    /** Which channel this record describes; an app and an ADB bridge are separate devices. */
    channel: text('channel').notNull(),
    status: text('status').notNull().default('active'),
    appVersion: text('app_version'),
    /**
     * Health per channel (§35.12 gate: App 与 ADB 健康分离). Two columns, never one derived from the
     * other: an ADB outage must not make the phone app look offline, and vice versa.
     */
    appHealth: text('app_health').notNull().default('unknown'),
    adbHealth: text('adb_health').notNull().default('unknown'),
    lastAppSeenAt: timestamp('last_app_seen_at', { withTimezone: true, mode: 'date' }),
    lastAdbSeenAt: timestamp('last_adb_seen_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('devices_name_uq').on(t.tenantId, t.name),
    check('devices_platform_ck', sql`${t.platform} in ('android','desktop','other')`),
    check('devices_channel_ck', sql`${t.channel} in ('app','adb','node')`),
    check('devices_status_ck', sql`${t.status} in ('active','revoked')`),
    check(
      'devices_health_ck',
      sql`${t.appHealth} in ('unknown','healthy','degraded','offline')
          and ${t.adbHealth} in ('unknown','healthy','degraded','offline')`,
    ),
  ],
);

export const deviceAuthorisations = pgTable(
  'device_authorisations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    deviceId: text('device_id').notNull(),
    /** notifications, battery, app_list, location, files, clipboard … each granted separately. */
    source: text('source').notNull(),
    granted: boolean('granted').notNull().default(false),
    /** What exactly was agreed: granularity, retention, exclusions. Shown to the user later. */
    detail: jsonb('detail')
      .notNull()
      .default(sql`'{}'::jsonb`),
    grantedBy: text('granted_by'),
    grantedAt: timestamp('granted_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('device_authorisations_uq').on(t.tenantId, t.deviceId, t.source),
    index('device_authorisations_device_idx').on(t.tenantId, t.deviceId),
    check('device_authorisations_source_ck', sql`length(${t.source}) between 2 and 40`),
  ],
);
