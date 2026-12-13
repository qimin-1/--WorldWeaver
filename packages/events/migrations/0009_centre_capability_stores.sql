CREATE TABLE "quiet_hours" (
	"tenant_id" text NOT NULL,
	"recipient_principal_id" text NOT NULL,
	"start_hour" integer,
	"end_hour" integer,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "quiet_hours_tenant_id_recipient_principal_id_pk" PRIMARY KEY("tenant_id","recipient_principal_id"),
	CONSTRAINT "quiet_hours_range_ck" CHECK (("quiet_hours"."start_hour" is null and "quiet_hours"."end_hour" is null) or ("quiet_hours"."start_hour" between 0 and 23 and "quiet_hours"."end_hour" between 0 and 23))
);
--> statement-breakpoint
CREATE TABLE "replay_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"scope" text NOT NULL,
	"task_id" text,
	"from_global_seq" bigint,
	"to_global_seq" bigint,
	"reference" text,
	"reason" text,
	"status" text DEFAULT 'requested' NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replay_requests_scope_ck" CHECK ("replay_requests"."scope" in ('task','events')),
	CONSTRAINT "replay_requests_status_ck" CHECK ("replay_requests"."status" in ('requested','running','completed','failed')),
	CONSTRAINT "replay_requests_target_ck" CHECK (("replay_requests"."scope" = 'task' and "replay_requests"."task_id" is not null) or ("replay_requests"."scope" = 'events' and "replay_requests"."from_global_seq" is not null and "replay_requests"."to_global_seq" is not null and "replay_requests"."to_global_seq" >= "replay_requests"."from_global_seq"))
);
--> statement-breakpoint
CREATE TABLE "regression_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"proposal_id" text NOT NULL,
	"test_name" text NOT NULL,
	"verdict" text NOT NULL,
	"detail" text,
	"sample_task_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recorded_by" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "regression_runs_verdict_ck" CHECK ("regression_runs"."verdict" in ('pass','fail','inconclusive'))
);
--> statement-breakpoint
CREATE INDEX "replay_requests_task_idx" ON "replay_requests" USING btree ("tenant_id","task_id");--> statement-breakpoint
CREATE INDEX "regression_runs_proposal_idx" ON "regression_runs" USING btree ("tenant_id","proposal_id","recorded_at");
