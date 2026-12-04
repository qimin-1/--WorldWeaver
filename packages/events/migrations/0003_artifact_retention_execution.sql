ALTER TABLE "artifacts" ADD COLUMN "legal_hold" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "deleted_at" timestamp with time zone;