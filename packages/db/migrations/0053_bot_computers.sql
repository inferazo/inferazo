ALTER TABLE "computers" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "snapshots" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "home_bytes" bigint;