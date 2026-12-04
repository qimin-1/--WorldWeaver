CREATE TABLE "data_deletion_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"target_user_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"decided_by" text,
	"scope_hash" text NOT NULL,
	"status" text DEFAULT 'awaiting_confirmation' NOT NULL,
	"preview" jsonb NOT NULL,
	"result" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_deletion_requests_status_ck" CHECK ("data_deletion_requests"."status" in ('awaiting_confirmation','completed','rejected','expired'))
);
--> statement-breakpoint
CREATE TABLE "data_transfers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"artifact_id" text NOT NULL,
	"from_region_id" text NOT NULL,
	"to_region_id" text NOT NULL,
	"purpose" text NOT NULL,
	"sensitivity" text NOT NULL,
	"data_hash" text NOT NULL,
	"retention" text NOT NULL,
	"status" text DEFAULT 'awaiting_user' NOT NULL,
	"requested_by" text NOT NULL,
	"approved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_transfers_status_ck" CHECK ("data_transfers"."status" in ('awaiting_user','approved','completed','rejected'))
);
--> statement-breakpoint
CREATE INDEX "data_deletion_requests_tenant_idx" ON "data_deletion_requests" USING btree ("tenant_id","target_user_id","created_at");--> statement-breakpoint
CREATE INDEX "data_transfers_tenant_idx" ON "data_transfers" USING btree ("tenant_id","artifact_id","created_at");