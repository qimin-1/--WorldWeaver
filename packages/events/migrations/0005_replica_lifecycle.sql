CREATE TABLE "replica_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"spec_id" text NOT NULL,
	"kind" text NOT NULL,
	"report" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"report_hash" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "replica_specs" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"proposal_id" text,
	"name" text NOT NULL,
	"goal" text NOT NULL,
	"capability" text NOT NULL,
	"inputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"outputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"non_goals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"compatibility" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"resource_limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"data_boundary" text NOT NULL,
	"license_review" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"acceptance" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"necessity_evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"spec_hash" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by" text NOT NULL,
	"approved_by" text,
	"canary_percent" integer DEFAULT 0 NOT NULL,
	"rollback" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replica_specs_status_ck" CHECK ("replica_specs"."status" in ('draft','reviewed','sandboxed','compared','verified','approved','canary','rolled_back')),
	CONSTRAINT "replica_specs_canary_ck" CHECK ("replica_specs"."canary_percent" between 0 and 100)
);
--> statement-breakpoint
CREATE INDEX "replica_reports_spec_idx" ON "replica_reports" USING btree ("tenant_id","spec_id","created_at");--> statement-breakpoint
CREATE INDEX "replica_specs_tenant_idx" ON "replica_specs" USING btree ("tenant_id","created_at");