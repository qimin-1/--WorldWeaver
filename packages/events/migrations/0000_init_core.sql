CREATE TABLE "action_candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"dedup_key" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"task_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "action_candidates_status_ck" CHECK ("action_candidates"."status" in ('open','converted','dismissed','expired'))
);
--> statement-breakpoint
CREATE TABLE "agent_definition_versions" (
	"agent_definition_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"tenant_id" text NOT NULL,
	"role" text NOT NULL,
	"definition" jsonb NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"published_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_definition_versions_agent_definition_id_version_no_pk" PRIMARY KEY("agent_definition_id","version_no")
);
--> statement-breakpoint
CREATE TABLE "agent_definitions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"role" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"current_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "agent_definitions_role_ck" CHECK ("agent_definitions"."role" in ('general_manager','region_manager','worker','npc','observer','verifier','archivist','region_creator','optimizer')),
	CONSTRAINT "agent_definitions_status_ck" CHECK ("agent_definitions"."status" in ('draft','active','paused','archived'))
);
--> statement-breakpoint
CREATE TABLE "agent_instances" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"agent_definition_id" text NOT NULL,
	"definition_version" integer NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"current_task_id" text,
	"current_region_id" text,
	"last_heartbeat_at" timestamp with time zone,
	"last_progress_at" timestamp with time zone,
	"current_step" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "agent_instances_status_ck" CHECK ("agent_instances"."status" in ('draft','active','sleeping','activating','idle','queued','reasoning','waiting_tool','executing','verifying','waiting_approval','waiting_input','blocked','paused','failed','terminated','archived'))
);
--> statement-breakpoint
CREATE TABLE "aggregate_streams" (
	"tenant_id" text NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"last_sequence" bigint DEFAULT 0 NOT NULL,
	"last_hash" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "aggregate_streams_pk" PRIMARY KEY("tenant_id","aggregate_type","aggregate_id")
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"task_attempt_id" text NOT NULL,
	"capability_name" text NOT NULL,
	"risk" text NOT NULL,
	"proposal_hash" text NOT NULL,
	"preview" jsonb NOT NULL,
	"policy_version" integer NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"requested_by" text NOT NULL,
	"decided_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"revoke_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "approvals_risk_ck" CHECK ("approvals"."risk" in ('R0','R1','R2','R3','R4')),
	CONSTRAINT "approvals_status_ck" CHECK ("approvals"."status" in ('proposed','previewed','awaiting_user','approved','rejected','expired','revoked','consumed'))
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"media_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"encryption" text,
	"storage_provider" text DEFAULT 'local' NOT NULL,
	"storage_key" text NOT NULL,
	"created_by" text NOT NULL,
	"source_task_id" text,
	"retention_policy" text DEFAULT 'default' NOT NULL,
	"sensitivity" text DEFAULT 'internal' NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifacts_sensitivity_ck" CHECK ("artifacts"."sensitivity" in ('public','internal','private','sensitive','secret'))
);
--> statement-breakpoint
CREATE TABLE "audit_alerts" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"severity" text NOT NULL,
	"category" text NOT NULL,
	"summary" text NOT NULL,
	"evidence_ref" text,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_alerts_severity_ck" CHECK ("audit_alerts"."severity" in ('info','warning','critical'))
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revocation_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "capabilities" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"major" smallint NOT NULL,
	"description" text NOT NULL,
	"input_schema_ref" text NOT NULL,
	"output_schema_ref" text NOT NULL,
	"read_only" boolean NOT NULL,
	"side_effects" boolean NOT NULL,
	"risk_level" text NOT NULL,
	"approval" text DEFAULT 'none' NOT NULL,
	"lease_mode" text DEFAULT 'shared' NOT NULL,
	"async_execution" boolean DEFAULT false NOT NULL,
	"cancel_supported" boolean DEFAULT false NOT NULL,
	"supports_result_query" boolean DEFAULT false NOT NULL,
	"unknown_result_policy" text DEFAULT 'reconcile_before_retry' NOT NULL,
	"max_sensitivity" text DEFAULT 'internal' NOT NULL,
	"timeout_seconds" integer DEFAULT 60 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "capabilities_risk_ck" CHECK ("capabilities"."risk_level" in ('R0','R1','R2','R3','R4')),
	CONSTRAINT "capabilities_approval_ck" CHECK ("capabilities"."approval" in ('none','policy','human_required','forbidden')),
	CONSTRAINT "capabilities_lease_ck" CHECK ("capabilities"."lease_mode" in ('shared','limited','exclusive','resource_exclusive')),
	CONSTRAINT "capabilities_unknown_ck" CHECK ("capabilities"."unknown_result_policy" in ('reconcile_before_retry','fail','query_then_retry'))
);
--> statement-breakpoint
CREATE TABLE "consumed_events" (
	"tenant_id" text NOT NULL,
	"consumer_name" text NOT NULL,
	"event_id" text NOT NULL,
	"consumed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "consumed_events_tenant_id_consumer_name_event_id_pk" PRIMARY KEY("tenant_id","consumer_name","event_id")
);
--> statement-breakpoint
CREATE TABLE "consumer_offsets" (
	"tenant_id" text NOT NULL,
	"consumer_name" text NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"last_sequence" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumer_offsets_pk" PRIMARY KEY("tenant_id","consumer_name","aggregate_type","aggregate_id")
);
--> statement-breakpoint
CREATE TABLE "device_authorisations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"device_id" text NOT NULL,
	"source" text NOT NULL,
	"granted" boolean DEFAULT false NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"granted_by" text,
	"granted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_authorisations_source_ck" CHECK (length("device_authorisations"."source") between 2 and 40)
);
--> statement-breakpoint
CREATE TABLE "devices" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"app_version" text,
	"app_health" text DEFAULT 'unknown' NOT NULL,
	"adb_health" text DEFAULT 'unknown' NOT NULL,
	"last_app_seen_at" timestamp with time zone,
	"last_adb_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devices_platform_ck" CHECK ("devices"."platform" in ('android','desktop','other')),
	CONSTRAINT "devices_channel_ck" CHECK ("devices"."channel" in ('app','adb','node')),
	CONSTRAINT "devices_status_ck" CHECK ("devices"."status" in ('active','revoked')),
	CONSTRAINT "devices_health_ck" CHECK ("devices"."app_health" in ('unknown','healthy','degraded','offline')
          and "devices"."adb_health" in ('unknown','healthy','degraded','offline'))
);
--> statement-breakpoint
CREATE TABLE "digital_twins" (
	"tenant_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"state" jsonb NOT NULL,
	"conflicts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_online" boolean DEFAULT false NOT NULL,
	"last_observed_at" timestamp with time zone NOT NULL,
	"freshness_ttl_seconds" integer DEFAULT 300 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "digital_twins_tenant_id_subject_type_subject_id_pk" PRIMARY KEY("tenant_id","subject_type","subject_id")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"global_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "events_global_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_type" text NOT NULL,
	"event_version" integer DEFAULT 1 NOT NULL,
	"spec_version" text DEFAULT '1.0' NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"sequence" bigint NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"node_id" text,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"principal_id" text,
	"agent_instance_id" text,
	"region_id" text,
	"presence_session_id" text,
	"task_id" text,
	"attempt_id" text,
	"trace_id" text,
	"correlation_id" text,
	"causation_id" text,
	"idempotency_key" text,
	"sensitivity" text DEFAULT 'internal' NOT NULL,
	"data" jsonb NOT NULL,
	"previous_hash" text,
	"hash" text,
	CONSTRAINT "events_sensitivity_ck" CHECK ("events"."sensitivity" in ('public','internal','private','sensitive','secret'))
);
--> statement-breakpoint
CREATE TABLE "exclusive_lease_claims" (
	"tenant_id" text NOT NULL,
	"resource_key" text NOT NULL,
	"lease_id" text NOT NULL,
	"fencing_token" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exclusive_lease_claims_tenant_id_resource_key_pk" PRIMARY KEY("tenant_id","resource_key")
);
--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"attempt_id" text,
	"agent_instance_id" text,
	"region_id" text,
	"kind" text NOT NULL,
	"note" text NOT NULL,
	"created_by" text NOT NULL,
	"proposal_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_kind_ck" CHECK ("feedback"."kind" in ('incorrect','slow','too_expensive','unsafe','missing_evidence','other'))
);
--> statement-breakpoint
CREATE TABLE "fencing_counters" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"value" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "global_controls" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"stopped" boolean DEFAULT false NOT NULL,
	"stopped_at" timestamp with time zone,
	"stopped_by" text,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_items" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"source_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"review_due_at" timestamp with time zone,
	"stale_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "knowledge_status_ck" CHECK ("knowledge_items"."status" in ('draft','in_review','published','expired','withdrawn','needs_review'))
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"scope" text NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"content_structured" jsonb,
	"source_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"confidence" numeric(4, 3) DEFAULT '0.900' NOT NULL,
	"sensitivity" text DEFAULT 'internal' NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"supersedes" text,
	"embedding_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "memories_scope_ck" CHECK ("memories"."scope" in ('instance','task','agent','region','global','user')),
	CONSTRAINT "memories_kind_ck" CHECK ("memories"."kind" in ('working','episodic','semantic','procedural')),
	CONSTRAINT "memories_status_ck" CHECK ("memories"."status" in ('proposed','active','superseded','expired','deleted')),
	CONSTRAINT "memories_sensitivity_ck" CHECK ("memories"."sensitivity" in ('public','internal','private','sensitive','secret'))
);
--> statement-breakpoint
CREATE TABLE "memory_versions" (
	"memory_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"tenant_id" text NOT NULL,
	"content" text NOT NULL,
	"content_structured" jsonb,
	"source_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_versions_memory_id_version_no_pk" PRIMARY KEY("memory_id","version_no")
);
--> statement-breakpoint
CREATE TABLE "model_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"config" jsonb NOT NULL,
	"max_sensitivity" text DEFAULT 'internal' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "model_profiles_sensitivity_ck" CHECK ("model_profiles"."max_sensitivity" in ('public','internal','private','sensitive','secret'))
);
--> statement-breakpoint
CREATE TABLE "model_providers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"kind" text NOT NULL,
	"display_name" text NOT NULL,
	"credential_ref" text,
	"base_url" text,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "model_providers_health_ck" CHECK ("model_providers"."health" in ('unknown','healthy','degraded','unhealthy'))
);
--> statement-breakpoint
CREATE TABLE "model_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"model" text NOT NULL,
	"agent_instance_id" text,
	"task_id" text,
	"attempt_id" text,
	"context_ref" text,
	"status" text DEFAULT 'prepared' NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"estimated_cost_minor" bigint,
	"actual_cost_minor" bigint,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"trace_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_requests_status_ck" CHECK ("model_requests"."status" in ('prepared','running','streaming','succeeded','failed','cancelled','unknown'))
);
--> statement-breakpoint
CREATE TABLE "news_digests" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"digest_date" text NOT NULL,
	"timezone" text NOT NULL,
	"facts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"opinions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"item_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "news_items" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"source_id" text NOT NULL,
	"url" text NOT NULL,
	"canonical_url" text NOT NULL,
	"title" text NOT NULL,
	"excerpt" text,
	"author" text,
	"published_at" timestamp with time zone NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"is_opinion" boolean DEFAULT false NOT NULL,
	"notified_at" timestamp with time zone,
	"artifact_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "news_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"cadence_minutes" integer DEFAULT 60 NOT NULL,
	"quiet_hours_start" integer,
	"quiet_hours_end" integer,
	"active" boolean DEFAULT true NOT NULL,
	"cursor" text,
	"last_fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "news_sources_quiet_ck" CHECK (("news_sources"."quiet_hours_start" is null and "news_sources"."quiet_hours_end" is null)
          or ("news_sources"."quiet_hours_start" between 0 and 23 and "news_sources"."quiet_hours_end" between 0 and 23)),
	CONSTRAINT "news_sources_cadence_ck" CHECK ("news_sources"."cadence_minutes" between 5 and 1440)
);
--> statement-breakpoint
CREATE TABLE "node_capabilities" (
	"node_id" text NOT NULL,
	"capability_name" text NOT NULL,
	"capability_major" smallint NOT NULL,
	"tenant_id" text NOT NULL,
	"constraints" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_capabilities_node_id_capability_name_capability_major_pk" PRIMARY KEY("node_id","capability_name","capability_major")
);
--> statement-breakpoint
CREATE TABLE "node_heartbeats" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"node_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"buffered_events" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"hostname" text NOT NULL,
	"os" text NOT NULL,
	"arch" text NOT NULL,
	"agent_version" text NOT NULL,
	"status" text DEFAULT 'enrolling' NOT NULL,
	"credential_hash" text,
	"online" boolean DEFAULT false NOT NULL,
	"last_heartbeat_at" timestamp with time zone,
	"clock_offset_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "nodes_status_ck" CHECK ("nodes"."status" in ('enrolling','active','degraded','offline','recovering','revoked','quarantined'))
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"recipient_principal_id" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "observations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"node_id" text,
	"connector_id" text NOT NULL,
	"external_id" text,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"observation_type" text NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"freshness_ttl_seconds" integer DEFAULT 300 NOT NULL,
	"confidence" numeric(4, 3) DEFAULT '1.000' NOT NULL,
	"sensitivity" text DEFAULT 'internal' NOT NULL,
	"raw_artifact_ref" text,
	"normalized_data" jsonb NOT NULL,
	"quality_flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dedup_key" text NOT NULL,
	"clock_suspect" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "observations_sensitivity_ck" CHECK ("observations"."sensitivity" in ('public','internal','private','sensitive','secret'))
);
--> statement-breakpoint
CREATE TABLE "optimization_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"area" text NOT NULL,
	"title" text NOT NULL,
	"root_cause" text NOT NULL,
	"summary" text NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"proposed_change" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"regression_test" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rollback" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"raised_by" text,
	"canary_percent" integer DEFAULT 0 NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"rolled_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "optimization_proposals_area_ck" CHECK ("optimization_proposals"."area" in ('prompt','routing','capacity','knowledge','verifier','adapter')),
	CONSTRAINT "optimization_proposals_cause_ck" CHECK ("optimization_proposals"."root_cause" in ('data','task_understanding','prompt','model_routing','tool_defect',
        'knowledge_stale','verification_missing','capacity')),
	CONSTRAINT "optimization_proposals_status_ck" CHECK ("optimization_proposals"."status" in ('draft','proposed','approved','canary','applied','rolled_back','rejected')),
	CONSTRAINT "optimization_proposals_canary_ck" CHECK ("optimization_proposals"."canary_percent" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"event_id" text NOT NULL,
	"topic" text NOT NULL,
	"payload" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	"last_error" text,
	"available_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "policies" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"kind" text NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "policy_decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"policy_version" integer NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"trace_id" text,
	"duration_ms" numeric(10, 3),
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_decisions_decision_ck" CHECK ("policy_decisions"."decision" in ('allow','deny'))
);
--> statement-breakpoint
CREATE TABLE "presence_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"agent_instance_id" text NOT NULL,
	"task_id" text NOT NULL,
	"region_id" text NOT NULL,
	"purpose" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"allowed_capabilities" jsonb NOT NULL,
	"data_scope" jsonb NOT NULL,
	"policy_version" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"revocation_reason" text,
	"remaining_budget_minor" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "presence_sessions_status_ck" CHECK ("presence_sessions"."status" in ('pending','active','suspended','expired','closed','revoked'))
);
--> statement-breakpoint
CREATE TABLE "principals" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text NOT NULL,
	"display_name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "principals_kind_ck" CHECK ("principals"."kind" in ('user','agent','node','system'))
);
--> statement-breakpoint
CREATE TABLE "project_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"repo_url" text NOT NULL,
	"version" text,
	"license" text,
	"summary" text NOT NULL,
	"score" integer NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"risks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"effort_estimate" text,
	"alternatives" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"converted_task_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_proposals_score_ck" CHECK ("project_proposals"."score" between 0 and 100),
	CONSTRAINT "project_proposals_status_ck" CHECK ("project_proposals"."status" in ('proposed','approved','rejected','converted'))
);
--> statement-breakpoint
CREATE TABLE "projection_checkpoints" (
	"tenant_id" text NOT NULL,
	"projection_name" text NOT NULL,
	"last_event_id" text,
	"last_sequence" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projection_checkpoints_tenant_id_projection_name_pk" PRIMARY KEY("tenant_id","projection_name")
);
--> statement-breakpoint
CREATE TABLE "projections" (
	"tenant_id" text NOT NULL,
	"projection_name" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"as_of_sequence" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projections_tenant_id_projection_name_key_pk" PRIMARY KEY("tenant_id","projection_name","key")
);
--> statement-breakpoint
CREATE TABLE "provider_capabilities" (
	"provider_id" text NOT NULL,
	"capability_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"contract_status" text DEFAULT 'unverified' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_capabilities_provider_id_capability_id_pk" PRIMARY KEY("provider_id","capability_id"),
	CONSTRAINT "provider_caps_contract_ck" CHECK ("provider_capabilities"."contract_status" in ('unverified','passing','failing'))
);
--> statement-breakpoint
CREATE TABLE "providers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"region_id" text NOT NULL,
	"display_name" text NOT NULL,
	"version" text NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"artifact_digest" text NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "providers_health_ck" CHECK ("providers"."health" in ('unknown','healthy','degraded','unhealthy'))
);
--> statement-breakpoint
CREATE TABLE "region_blueprints" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"purpose" text NOT NULL,
	"region_kind" text NOT NULL,
	"blueprint_version" integer DEFAULT 1 NOT NULL,
	"provider_candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"data_inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"roles" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"memory_scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capacity" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"nodes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"budget" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ui_spec" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tests" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rollout_plan" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"exit_plan" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"risks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"source_proposal_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "region_blueprints_status_ck" CHECK ("region_blueprints"."status" in ('draft','proposed','approved','packaged','tested','canary','active','retired','rejected'))
);
--> statement-breakpoint
CREATE TABLE "region_deployments" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region_id" text NOT NULL,
	"region_version" integer NOT NULL,
	"node_id" text,
	"runtime_kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"capacity" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "region_deployments_status_ck" CHECK ("region_deployments"."status" in ('pending','provisioning','running','degraded','draining','stopped','failed'))
);
--> statement-breakpoint
CREATE TABLE "region_packages" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"blueprint_id" text NOT NULL,
	"version" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"digest" text NOT NULL,
	"status" text DEFAULT 'built' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "region_packages_status_ck" CHECK ("region_packages"."status" in ('built','rejected','sandboxed'))
);
--> statement-breakpoint
CREATE TABLE "region_versions" (
	"region_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"tenant_id" text NOT NULL,
	"bundle" jsonb NOT NULL,
	"capability_versions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "region_versions_region_id_version_no_pk" PRIMARY KEY("region_id","version_no")
);
--> statement-breakpoint
CREATE TABLE "regions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"kind" text NOT NULL,
	"desired_state" text DEFAULT 'proposed' NOT NULL,
	"actual_state" text DEFAULT 'proposed' NOT NULL,
	"current_version" integer DEFAULT 0 NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "regions_kind_ck" CHECK ("regions"."kind" in ('device','service','virtual')),
	CONSTRAINT "regions_state_ck" CHECK ("regions"."actual_state" in ('proposed','designing','awaiting_approval','provisioning','testing','quarantined','ready','active','degraded','paused','draining','migrating','updating','rolling_back','retired','failed')),
	CONSTRAINT "regions_health_ck" CHECK ("regions"."health" in ('unknown','healthy','degraded','unhealthy'))
);
--> statement-breakpoint
CREATE TABLE "sandbox_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"package_id" text NOT NULL,
	"status" text NOT NULL,
	"contract_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fault_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cleanup" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"production_grants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_runs_status_ck" CHECK ("sandbox_runs"."status" in ('running','passed','failed'))
);
--> statement-breakpoint
CREATE TABLE "secret_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"secret_id" text NOT NULL,
	"task_id" text NOT NULL,
	"attempt_id" text,
	"capability_name" text NOT NULL,
	"target_service" text NOT NULL,
	"node_id" text,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"used_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secret_grants_uses_ck" CHECK ("secret_grants"."used_count" >= 0 and "secret_grants"."used_count" <= "secret_grants"."max_uses")
);
--> statement-breakpoint
CREATE TABLE "secrets_metadata" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"provider_kind" text NOT NULL,
	"vault_ref" text NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rotated_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"attempt_no" integer NOT NULL,
	"agent_instance_id" text,
	"status" text DEFAULT 'running' NOT NULL,
	"superseded" boolean DEFAULT false NOT NULL,
	"result" jsonb,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_attempts_status_ck" CHECK ("task_attempts"."status" in ('running','succeeded','failed','cancelled','result_unknown','superseded'))
);
--> statement-breakpoint
CREATE TABLE "task_dependencies" (
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"depends_on_task_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_dependencies_task_id_depends_on_task_id_pk" PRIMARY KEY("task_id","depends_on_task_id"),
	CONSTRAINT "task_deps_no_self_ck" CHECK ("task_dependencies"."task_id" <> "task_dependencies"."depends_on_task_id")
);
--> statement-breakpoint
CREATE TABLE "task_inbox" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"agent_instance_id" text NOT NULL,
	"task_id" text,
	"session_id" text,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_inbox_kind_ck" CHECK ("task_inbox"."kind" in ('query','suggestion','change_request','control','new_task'))
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"title" text NOT NULL,
	"goal" text NOT NULL,
	"created_by" text NOT NULL,
	"spec" jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"allowed_regions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allowed_capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"parent_task_id" text,
	"priority" smallint DEFAULT 0 NOT NULL,
	"idempotency_key" text,
	"idempotency_window_seconds" integer,
	"budget" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"spent_model_minor" bigint DEFAULT 0 NOT NULL,
	"spent_tool_minor" bigint DEFAULT 0 NOT NULL,
	"current_attempt_id" text,
	"queued_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "tasks_status_ck" CHECK ("tasks"."status" in ('draft','proposed','awaiting_approval','queued','dispatching','running','waiting_tool','waiting_input','verifying','retry_wait','blocked','succeeded','failed','cancel_requested','cancelled','partially_succeeded','result_unknown'))
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "tenants_status_ck" CHECK ("tenants"."status" in ('active','suspended','archived'))
);
--> statement-breakpoint
CREATE TABLE "tool_leases" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"presence_session_id" text NOT NULL,
	"task_attempt_id" text NOT NULL,
	"capability_id" text NOT NULL,
	"resource_key" text NOT NULL,
	"mode" text NOT NULL,
	"fencing_token" bigint NOT NULL,
	"status" text DEFAULT 'held' NOT NULL,
	"acquired_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_renewed_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_leases_mode_ck" CHECK ("tool_leases"."mode" in ('shared','limited','exclusive','resource_exclusive')),
	CONSTRAINT "tool_leases_status_ck" CHECK ("tool_leases"."status" in ('held','releasing','released','expired','revoked'))
);
--> statement-breakpoint
CREATE TABLE "tool_operations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"task_attempt_id" text NOT NULL,
	"capability_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"normalized_input_hash" text NOT NULL,
	"provider_operation_id" text,
	"status" text DEFAULT 'requested' NOT NULL,
	"result_artifact_id" text,
	"last_known_state" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_operations_status_ck" CHECK ("tool_operations"."status" in ('requested','validated','authorized','lease_pending','leased','dispatched','running','succeeded','failed','unknown','reconciling','verified','failed_verification','released','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "usage_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"model_request_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"agent_instance_id" text,
	"task_id" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_minor" bigint DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_interventions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"kind" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"reason" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_interventions_kind_ck" CHECK ("user_interventions"."kind" in ('global_stop','global_resume','region_pause','region_resume','agent_pause','agent_resume','task_cancel','session_revoke','node_revoke','secret_rotate','layout_change','feedback'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"display_name" text NOT NULL,
	"role" text DEFAULT 'owner' NOT NULL,
	"second_factor_enabled" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "users_role_ck" CHECK ("users"."role" in ('owner','operator','observer'))
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"task_attempt_id" text NOT NULL,
	"verifier_principal_id" text NOT NULL,
	"criteria_version" integer NOT NULL,
	"checks" jsonb NOT NULL,
	"evidence_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"conclusion" text DEFAULT 'pending' NOT NULL,
	"failure_reason" text,
	"reverify_of" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verifications_conclusion_ck" CHECK ("verifications"."conclusion" in ('pending','passed','failed','inconclusive','not_required'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "action_candidates_dedup_uq" ON "action_candidates" USING btree ("tenant_id","dedup_key");--> statement-breakpoint
CREATE INDEX "action_candidates_status_idx" ON "action_candidates" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "agent_def_versions_tenant_idx" ON "agent_definition_versions" USING btree ("tenant_id","agent_definition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_definitions_slug_uq" ON "agent_definitions" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "agent_definitions_tenant_idx" ON "agent_definitions" USING btree ("tenant_id","status","role");--> statement-breakpoint
CREATE INDEX "agent_instances_tenant_idx" ON "agent_instances" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "agent_instances_def_idx" ON "agent_instances" USING btree ("tenant_id","agent_definition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_single_open_per_attempt" ON "approvals" USING btree ("tenant_id","task_attempt_id") WHERE "approvals"."status" in ('proposed','previewed','awaiting_user','approved');--> statement-breakpoint
CREATE INDEX "approvals_status_idx" ON "approvals" USING btree ("tenant_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "artifacts_tenant_hash_idx" ON "artifacts" USING btree ("tenant_id","content_hash");--> statement-breakpoint
CREATE INDEX "artifacts_task_idx" ON "artifacts" USING btree ("tenant_id","source_task_id");--> statement-breakpoint
CREATE INDEX "audit_alerts_open_idx" ON "audit_alerts" USING btree ("tenant_id","severity") WHERE "audit_alerts"."acknowledged_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sessions_token_uq" ON "auth_sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_sessions_user_idx" ON "auth_sessions" USING btree ("tenant_id","user_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "capabilities_name_major_uq" ON "capabilities" USING btree ("tenant_id","name","major");--> statement-breakpoint
CREATE INDEX "capabilities_risk_idx" ON "capabilities" USING btree ("tenant_id","risk_level");--> statement-breakpoint
CREATE INDEX "consumed_events_time_idx" ON "consumed_events" USING btree ("consumed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "device_authorisations_uq" ON "device_authorisations" USING btree ("tenant_id","device_id","source");--> statement-breakpoint
CREATE INDEX "device_authorisations_device_idx" ON "device_authorisations" USING btree ("tenant_id","device_id");--> statement-breakpoint
CREATE UNIQUE INDEX "devices_name_uq" ON "devices" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "events_aggregate_seq_uq" ON "events" USING btree ("aggregate_type","aggregate_id","sequence");--> statement-breakpoint
CREATE INDEX "events_tenant_type_time_idx" ON "events" USING btree ("tenant_id","event_type","occurred_at");--> statement-breakpoint
CREATE INDEX "events_tenant_aggregate_idx" ON "events" USING btree ("tenant_id","aggregate_type","aggregate_id","sequence");--> statement-breakpoint
CREATE INDEX "events_task_idx" ON "events" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "events_trace_idx" ON "events" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "events_tenant_global_seq_idx" ON "events" USING btree ("tenant_id","global_seq");--> statement-breakpoint
CREATE UNIQUE INDEX "exclusive_claims_lease_uq" ON "exclusive_lease_claims" USING btree ("lease_id");--> statement-breakpoint
CREATE INDEX "feedback_task_idx" ON "feedback" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "feedback_open_idx" ON "feedback" USING btree ("tenant_id","created_at") WHERE "feedback"."proposal_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_slug_uq" ON "knowledge_items" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "memories_scope_idx" ON "memories" USING btree ("tenant_id","scope","owner_id","status");--> statement-breakpoint
CREATE INDEX "memories_expiry_idx" ON "memories" USING btree ("tenant_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "model_profiles_slug_uq" ON "model_profiles" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "model_providers_slug_uq" ON "model_providers" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "model_requests_task_idx" ON "model_requests" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "model_requests_provider_idx" ON "model_requests" USING btree ("tenant_id","provider_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "news_digests_day_uq" ON "news_digests" USING btree ("tenant_id","digest_date","timezone");--> statement-breakpoint
CREATE UNIQUE INDEX "news_items_source_url_uq" ON "news_items" USING btree ("tenant_id","source_id","canonical_url");--> statement-breakpoint
CREATE INDEX "news_items_dedupe_idx" ON "news_items" USING btree ("tenant_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "news_items_recent_idx" ON "news_items" USING btree ("tenant_id","published_at");--> statement-breakpoint
CREATE UNIQUE INDEX "news_sources_url_uq" ON "news_sources" USING btree ("tenant_id","url");--> statement-breakpoint
CREATE INDEX "node_heartbeats_node_time_idx" ON "node_heartbeats" USING btree ("tenant_id","node_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_slug_uq" ON "nodes" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "nodes_status_idx" ON "nodes" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "notifications_recipient_idx" ON "notifications" USING btree ("tenant_id","recipient_principal_id","read_at");--> statement-breakpoint
CREATE UNIQUE INDEX "observations_dedup_uq" ON "observations" USING btree ("tenant_id","dedup_key");--> statement-breakpoint
CREATE INDEX "observations_subject_idx" ON "observations" USING btree ("tenant_id","subject_id","observation_type","occurred_at");--> statement-breakpoint
CREATE INDEX "optimization_proposals_status_idx" ON "optimization_proposals" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_event_uq" ON "outbox" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "outbox" USING btree ("available_at","created_at") WHERE "outbox"."published_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "policies_slug_uq" ON "policies" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "policy_decisions_principal_idx" ON "policy_decisions" USING btree ("tenant_id","principal_id","occurred_at");--> statement-breakpoint
CREATE INDEX "presence_sessions_active_idx" ON "presence_sessions" USING btree ("tenant_id","region_id","status") WHERE "presence_sessions"."status" = 'active';--> statement-breakpoint
CREATE INDEX "presence_sessions_task_idx" ON "presence_sessions" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "principals_kind_ref_uq" ON "principals" USING btree ("tenant_id","kind","ref_id");--> statement-breakpoint
CREATE INDEX "principals_tenant_idx" ON "principals" USING btree ("tenant_id","kind");--> statement-breakpoint
CREATE INDEX "project_proposals_status_idx" ON "project_proposals" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "providers_slug_uq" ON "providers" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "providers_region_idx" ON "providers" USING btree ("tenant_id","region_id");--> statement-breakpoint
CREATE UNIQUE INDEX "region_blueprints_slug_uq" ON "region_blueprints" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "region_blueprints_status_idx" ON "region_blueprints" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "region_deployments_region_idx" ON "region_deployments" USING btree ("tenant_id","region_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "region_packages_digest_uq" ON "region_packages" USING btree ("tenant_id","digest");--> statement-breakpoint
CREATE INDEX "region_packages_blueprint_idx" ON "region_packages" USING btree ("tenant_id","blueprint_id");--> statement-breakpoint
CREATE INDEX "region_versions_tenant_idx" ON "region_versions" USING btree ("tenant_id","region_id");--> statement-breakpoint
CREATE UNIQUE INDEX "regions_slug_uq" ON "regions" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "regions_state_idx" ON "regions" USING btree ("tenant_id","actual_state");--> statement-breakpoint
CREATE INDEX "sandbox_runs_package_idx" ON "sandbox_runs" USING btree ("tenant_id","package_id");--> statement-breakpoint
CREATE INDEX "secret_grants_task_idx" ON "secret_grants" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "secret_grants_expiry_idx" ON "secret_grants" USING btree ("tenant_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_metadata_name_uq" ON "secrets_metadata" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "task_attempts_no_uq" ON "task_attempts" USING btree ("task_id","attempt_no");--> statement-breakpoint
CREATE INDEX "task_attempts_task_idx" ON "task_attempts" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "task_inbox_agent_idx" ON "task_inbox" USING btree ("tenant_id","agent_instance_id","claimed_at");--> statement-breakpoint
CREATE INDEX "tasks_queue_idx" ON "tasks" USING btree ("tenant_id","status","priority","created_at");--> statement-breakpoint
CREATE INDEX "tasks_parent_idx" ON "tasks" USING btree ("tenant_id","parent_task_id");--> statement-breakpoint
CREATE INDEX "tasks_idempotency_idx" ON "tasks" USING btree ("tenant_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_slug_uq" ON "tenants" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "tool_leases_resource_idx" ON "tool_leases" USING btree ("tenant_id","resource_key","status");--> statement-breakpoint
CREATE INDEX "tool_leases_session_idx" ON "tool_leases" USING btree ("tenant_id","presence_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tool_operations_idem_uq" ON "tool_operations" USING btree ("tenant_id","capability_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "tool_operations_attempt_idx" ON "tool_operations" USING btree ("tenant_id","task_attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_ledger_request_uq" ON "usage_ledger" USING btree ("model_request_id");--> statement-breakpoint
CREATE INDEX "usage_ledger_task_idx" ON "usage_ledger" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "user_interventions_kind_idx" ON "user_interventions" USING btree ("tenant_id","kind","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_tenant_username_uq" ON "users" USING btree ("tenant_id","username");--> statement-breakpoint
CREATE INDEX "users_tenant_idx" ON "users" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "verifications_task_idx" ON "verifications" USING btree ("tenant_id","task_id");