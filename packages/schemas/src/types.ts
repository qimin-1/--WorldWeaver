/**
 * TypeScript mirrors of the published JSON Schemas.
 *
 * These are hand-written rather than generated so the repository has no build step that can
 * silently change a public contract. The tests in `schemas.test.ts` validate representative
 * documents against both the schema and these types, which is what keeps the mirror honest.
 */

import type { Sensitivity } from '@world-harness/protocol';

export type RiskLevel = 'R0' | 'R1' | 'R2' | 'R3' | 'R4';
export type ApprovalRequirement = 'none' | 'policy' | 'human_required' | 'forbidden';
export type LeaseMode = 'shared' | 'limited' | 'exclusive' | 'resource_exclusive';
export type RegionKind =
  'service' | 'device' | 'virtual' | 'information' | 'research' | 'workspace';

export type AgentRole =
  | 'general_manager'
  | 'region_manager'
  | 'worker'
  | 'npc'
  | 'observer'
  | 'verifier'
  | 'archivist'
  | 'region_creator'
  | 'optimizer';

export interface AgentDefinitionDocument {
  readonly id: string;
  readonly tenant_id: string;
  readonly slug: string;
  readonly display_name?: string;
  readonly version: number;
  readonly role: AgentRole;
  readonly status: 'draft' | 'active' | 'paused' | 'archived';
  readonly model_policy: {
    readonly profile_ref: string;
    readonly allowed_fallbacks?: readonly string[];
  };
  readonly region_access?: readonly {
    readonly region_ref: string;
    readonly access: 'deny' | 'observe' | 'task_only' | 'manage';
  }[];
  readonly memory_policy: {
    readonly read_scopes: readonly string[];
    readonly write_scope: string;
    readonly max_context_items?: number;
  };
  readonly budget_policy: {
    readonly max_model_cost?: number;
    readonly max_steps?: number;
    readonly max_active_tasks?: number;
  };
  readonly trigger_policy?: Record<string, unknown>;
  readonly persona_artifact_ref?: string | null;
}

export interface RuntimeRequirementSet {
  readonly os: string;
  readonly arch: string;
  readonly gpu?: boolean;
  readonly memory_mb?: number;
  readonly disk_mb?: number;
  readonly network: string;
  readonly devices?: readonly string[];
}

export interface RegionBlueprintDocument {
  readonly blueprint_id: string;
  readonly tenant_id: string;
  readonly version: number;
  readonly kind: RegionKind;
  readonly objective: string;
  readonly runtime_requirements: {
    readonly required: RuntimeRequirementSet;
    readonly optional?: Partial<RuntimeRequirementSet>;
    readonly node_ids?: readonly string[];
  };
  readonly roles: readonly { readonly name: string; readonly purpose: string }[];
  readonly capabilities: readonly string[];
  readonly capacity: {
    readonly max_workers: number;
    readonly max_observers: number;
    readonly max_running_tasks?: number;
    readonly max_queued_tasks?: number;
    readonly per_agent_tasks?: number;
    readonly admission_timeout_seconds?: number;
    readonly session_ttl_seconds?: number;
  };
  readonly data_policy: {
    readonly inputs: readonly string[];
    readonly outputs: readonly string[];
    readonly persistence_paths?: readonly string[];
    readonly retention_days: number;
    readonly sensitivity: Sensitivity;
  };
  readonly memory_policy: {
    readonly scopes: readonly string[];
    readonly retention: string;
    readonly approval_required: boolean;
    readonly cross_region_sharing?: boolean;
  };
  readonly security_policy: {
    readonly default_network: 'deny' | 'allowlist' | 'open';
    readonly secrets: 'none' | 'grant_only' | 'vault';
    readonly isolation: 'process' | 'container' | 'vm';
    readonly allowed_secret_scopes?: readonly string[];
  };
  readonly ui_proposal: {
    readonly title: string;
    readonly components: readonly Record<string, unknown>[];
  };
  readonly test_plan: {
    readonly contract: readonly string[];
    readonly fault: readonly string[];
    readonly security: readonly string[];
    readonly recovery: readonly string[];
  };
  readonly lifecycle_policy: {
    readonly rollout_steps: readonly string[];
    readonly exit_steps: readonly string[];
    readonly data_handling: string;
  };
  readonly approval_policy: {
    readonly activation: 'human_required' | 'policy';
    readonly retirement: 'human_required' | 'policy';
    readonly capability_overrides?: Readonly<Record<string, ApprovalRequirement>>;
  };
  readonly provider_candidates?: readonly {
    readonly name: string;
    readonly source: string;
    readonly license: string;
  }[];
  readonly created_by?: string;
  readonly created_at?: string;
  readonly status?: string;
}

export interface CapabilityDocument {
  readonly capability_id: string;
  readonly name: string;
  readonly version: number;
  readonly description: string;
  readonly input_schema_ref: string;
  readonly output_schema_ref: string;
  readonly side_effects: boolean;
  readonly read_only: boolean;
  readonly risk: RiskLevel;
  readonly idempotency: {
    readonly required: boolean;
    readonly key_fields: readonly string[];
    readonly supports_result_query: boolean;
  };
  readonly concurrency: {
    readonly lease_mode: LeaseMode;
    readonly resource_key_template?: string;
    readonly max_parallel: number;
  };
  readonly execution: {
    readonly async: boolean;
    readonly timeout_seconds: number;
    readonly cancel_supported: boolean;
    readonly unknown_result_policy: 'reconcile_before_retry' | 'fail' | 'query_then_retry';
  };
  readonly security: {
    readonly data_sensitivity: Sensitivity;
    readonly approval: ApprovalRequirement;
    readonly allowed_secret_scopes?: readonly string[];
  };
  readonly verification: { readonly required_evidence: readonly string[] };
}

export interface PresenceSessionDocument {
  readonly session_id: string;
  readonly tenant_id: string;
  readonly agent_instance_id: string;
  readonly task_id: string;
  readonly region_id: string;
  readonly purpose: 'worker' | 'observer';
  readonly allowed_capabilities: readonly string[];
  readonly data_scope: Record<string, unknown>;
  readonly budget_remaining?: number;
  readonly approval_policy_version: number;
  readonly status: 'pending' | 'active' | 'suspended' | 'expired' | 'closed' | 'revoked';
  readonly created_at: string;
  readonly expires_at: string;
  readonly closed_at?: string;
  readonly revocation_reason?: string;
}

export interface ApprovalDocument {
  readonly approval_id: string;
  readonly tenant_id: string;
  readonly task_id: string;
  readonly attempt_id: string;
  readonly capability: string;
  readonly risk: RiskLevel;
  readonly proposal_hash: string;
  readonly preview: Record<string, unknown>;
  readonly policy_version: number;
  readonly status:
    | 'proposed'
    | 'previewed'
    | 'awaiting_user'
    | 'approved'
    | 'rejected'
    | 'expired'
    | 'revoked'
    | 'consumed';
  readonly requested_by: string;
  readonly approved_by?: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  readonly consumed_at?: string | null;
  readonly revoke_reason?: string | null;
}

export interface VerificationDocument {
  readonly verification_id: string;
  readonly tenant_id: string;
  readonly task_id: string;
  readonly attempt_id: string;
  readonly criteria_version: number;
  readonly verifier_principal_id: string;
  readonly evidence: readonly {
    readonly grade: 'E0' | 'E1' | 'E2' | 'E3' | 'E4';
    readonly source: string;
    readonly ref: string;
    readonly observedAt?: string;
  }[];
  readonly checks: readonly {
    readonly name: string;
    readonly expected: unknown;
    readonly actual: unknown;
    readonly passed: boolean;
    readonly evidenceRef?: string;
    readonly checked_at?: string;
  }[];
  readonly conclusion: 'pending' | 'passed' | 'failed' | 'inconclusive' | 'not_required';
  readonly failure_reason?: string | null;
  readonly reverify_of?: string | null;
}

export interface PolicyDecisionDocument {
  readonly decision_id: string;
  readonly tenant_id: string;
  readonly principal_id: string;
  readonly action: string;
  readonly resource_type: string;
  readonly resource_id?: string | null;
  readonly context_summary?: Record<string, unknown>;
  readonly policy_version: number;
  readonly decision: 'allow' | 'deny';
  readonly reason: string;
  readonly duration_ms?: number;
  readonly trace_id?: string | null;
  readonly occurred_at: string;
}

export interface UIProjectionDocument {
  readonly projection_version: number;
  readonly as_of_sequence: number;
  readonly as_of_event_id?: string | null;
  readonly generated_at: string;
  readonly viewer_principal: string;
  readonly world: {
    readonly regions: readonly Record<string, unknown>[];
    readonly agents: readonly Record<string, unknown>[];
    readonly links: readonly Record<string, unknown>[];
  };
  readonly permissions: Record<string, unknown>;
}

export interface MemoryRecordDocument {
  readonly memory_id: string;
  readonly tenant_id: string;
  readonly scope: 'instance' | 'task' | 'agent' | 'region' | 'global' | 'user';
  readonly owner_id: string;
  readonly kind: 'working' | 'episodic' | 'semantic' | 'procedural';
  readonly content: string;
  readonly content_structured?: Record<string, unknown>;
  readonly source_refs: readonly string[];
  readonly created_by: string;
  readonly confidence?: number;
  readonly sensitivity: Sensitivity;
  readonly status: 'proposed' | 'active' | 'superseded' | 'expired' | 'deleted';
  readonly version: number;
  readonly valid_from: string;
  readonly valid_to?: string | null;
  readonly expires_at?: string | null;
}

export interface ObservationDocument {
  readonly observation_id: string;
  readonly tenant_id: string;
  readonly node_id?: string | null;
  readonly connector_id: string;
  readonly external_id?: string | null;
  readonly subject_type: string;
  readonly subject_id: string;
  readonly observation_type: string;
  readonly schema_version?: number;
  readonly occurred_at: string;
  readonly observed_at: string;
  readonly received_at: string;
  readonly freshness_ttl_seconds?: number;
  readonly confidence?: number;
  readonly sensitivity: Sensitivity;
  readonly quality_flags?: readonly string[];
  readonly dedup_key: string;
  readonly clock_suspect?: boolean;
  readonly normalized_data: Record<string, unknown>;
}

export interface NodeHeartbeatDocument {
  readonly message_id?: string;
  readonly node_id: string;
  readonly sent_at?: string;
  readonly occurred_at: string;
  readonly credential: string;
  readonly summary?: {
    readonly cpuPercent?: number;
    readonly memoryUsedBytes?: number;
    readonly memoryTotalBytes?: number;
    readonly diskUsedPercent?: number;
    readonly diskTotalBytes?: number;
    readonly diskAvailableBytes?: number;
    readonly loadAvg?: readonly number[];
    readonly runningTasks?: number;
  };
  readonly bufferedEvents?: number;
  readonly clockOffsetMs?: number;
}

export type MigrationStage =
  | 'requested'
  | 'validating'
  | 'snapshotting'
  | 'draining'
  | 'transferring'
  | 'restoring'
  | 'verifying'
  | 'cutover'
  | 'completed'
  | 'rolling_back'
  | 'manual_recovery'
  | 'cancelled';

export interface RegionMigrationDocument {
  readonly migration_id: string;
  readonly tenant_id: string;
  readonly region_id: string;
  readonly from_node_id?: string | null;
  readonly to_node_id: string;
  readonly stage: MigrationStage;
  readonly plan: {
    readonly maintenance_window: string;
    readonly data_plan: string;
    readonly snapshot_ref?: string | null;
    readonly read_only_during_transfer: boolean;
  };
  readonly requested_by: string;
  readonly reason: string;
  readonly failure_reason?: string | null;
  readonly requested_at: string;
  readonly completed_at?: string | null;
}

export interface WorldLayoutDocument {
  readonly tenant_id: string;
  readonly principal_id: string;
  readonly layout_version: number;
  readonly regions: readonly {
    readonly region_id: string;
    readonly x: number;
    readonly y: number;
    readonly width?: number;
    readonly height?: number;
  }[];
  readonly viewport?: {
    readonly zoom: number;
    readonly center_x?: number;
    readonly center_y?: number;
  };
  readonly updated_at?: string;
}
