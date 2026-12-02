CREATE TABLE "region_migrations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region_id" text NOT NULL,
	"from_node_id" text,
	"to_node_id" text NOT NULL,
	"stage" text DEFAULT 'requested' NOT NULL,
	"plan" jsonb NOT NULL,
	"requested_by" text NOT NULL,
	"reason" text NOT NULL,
	"failure_reason" text,
	"requested_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "region_migrations_stage_ck" CHECK ("region_migrations"."stage" in ('requested','validating','snapshotting','draining','transferring','restoring','verifying','cutover','completed','rolling_back','manual_recovery','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "world_layouts" (
	"tenant_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"layout_version" integer DEFAULT 1 NOT NULL,
	"regions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"viewport" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "world_layouts_tenant_id_principal_id_pk" PRIMARY KEY("tenant_id","principal_id")
);
--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "runtime_requirements" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "data_policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "memory_policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "security_policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "test_plan" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "lifecycle_policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "region_blueprints" ADD COLUMN "approval_policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "region_migrations_region_idx" ON "region_migrations" USING btree ("tenant_id","region_id","requested_at");--> statement-breakpoint
CREATE UNIQUE INDEX "region_migrations_active_uq" ON "region_migrations" USING btree ("tenant_id","region_id") WHERE "region_migrations"."stage" not in ('completed','cancelled','manual_recovery');