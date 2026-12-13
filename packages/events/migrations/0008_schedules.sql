CREATE TABLE "schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"goal" text NOT NULL,
	"completion_criteria" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allowed_regions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allowed_capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cron" text,
	"interval_minutes" integer,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"budget_minor" integer,
	"daily_budget_minor" integer,
	"overlap_policy" text DEFAULT 'skip' NOT NULL,
	"catch_up" text DEFAULT 'none' NOT NULL,
	"jitter_seconds" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"pause_reason" text,
	"paused_at" timestamp with time zone,
	"paused_by" text,
	"remaining_runs" integer,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_task_id" text,
	"last_outcome" text,
	"run_count" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "schedules_status_ck" CHECK ("schedules"."status" in ('active','paused','ended')),
	CONSTRAINT "schedules_overlap_ck" CHECK ("schedules"."overlap_policy" in ('skip','queue_one','allow')),
	CONSTRAINT "schedules_catch_up_ck" CHECK ("schedules"."catch_up" in ('none','catch_up_once')),
	CONSTRAINT "schedules_clock_ck" CHECK (("schedules"."cron" is not null and "schedules"."interval_minutes" is null) or ("schedules"."cron" is null and "schedules"."interval_minutes" is not null)),
	CONSTRAINT "schedules_interval_ck" CHECK ("schedules"."interval_minutes" is null or "schedules"."interval_minutes" between 1 and 10080),
	CONSTRAINT "schedules_budget_ck" CHECK (("schedules"."budget_minor" is null or "schedules"."budget_minor" >= 0) and ("schedules"."daily_budget_minor" is null or "schedules"."daily_budget_minor" >= 0)),
	CONSTRAINT "schedules_remaining_ck" CHECK ("schedules"."remaining_runs" is null or "schedules"."remaining_runs" >= 0),
	CONSTRAINT "schedules_pause_ck" CHECK ("schedules"."status" <> 'paused' or "schedules"."pause_reason" is not null)
);
--> statement-breakpoint
CREATE TABLE "schedule_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"schedule_id" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"fired_at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"detail" text,
	"task_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "schedule_runs_outcome_ck" CHECK ("schedule_runs"."outcome" in ('created','skipped_overlap','skipped_daily_budget','skipped_missed','skipped_no_region','refused','failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_slug_uq" ON "schedules" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE INDEX "schedules_due_idx" ON "schedules" USING btree ("tenant_id","status","next_run_at");--> statement-breakpoint
CREATE UNIQUE INDEX "schedule_runs_due_uq" ON "schedule_runs" USING btree ("schedule_id","due_at");--> statement-breakpoint
CREATE INDEX "schedule_runs_schedule_idx" ON "schedule_runs" USING btree ("tenant_id","schedule_id","fired_at");
