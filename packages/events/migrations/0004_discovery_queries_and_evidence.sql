CREATE TABLE "discovery_candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"query_id" text NOT NULL,
	"name" text NOT NULL,
	"repo_url" text NOT NULL,
	"canonical_repo_url" text NOT NULL,
	"source_evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "discovery_queries" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"goal" text NOT NULL,
	"topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tech_stack" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"deployment" text DEFAULT 'server' NOT NULL,
	"resource_limit" text DEFAULT 'lightweight' NOT NULL,
	"license_preference" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"exclusions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sources" jsonb DEFAULT '["github"]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "query_id" text;--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "requirement_version" text DEFAULT 'legacy-v1' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "weight_version" text DEFAULT 'discovery-v1' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "unknowns" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "match_details" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "recommendation" text DEFAULT 'needs_adapter' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_proposals" ADD COLUMN "replica_recommendation" text;--> statement-breakpoint
CREATE UNIQUE INDEX "discovery_candidates_query_repo_uq" ON "discovery_candidates" USING btree ("tenant_id","query_id","canonical_repo_url");--> statement-breakpoint
CREATE INDEX "discovery_queries_tenant_idx" ON "discovery_queries" USING btree ("tenant_id","created_at");--> statement-breakpoint
ALTER TABLE "project_proposals" ADD CONSTRAINT "project_proposals_recommendation_ck" CHECK ("project_proposals"."recommendation" in ('direct','needs_adapter','partial','replica'));