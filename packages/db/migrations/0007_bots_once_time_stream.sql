ALTER TABLE "tenant_settings" ADD COLUMN "timezone" text;--> statement-breakpoint
ALTER TABLE "bot_approvals" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "state" text;--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "activity" text;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "run_at" timestamp with time zone;--> statement-breakpoint
-- Existing bots may ask for routines in chat too (a new routine always waits for an admin's approval).
UPDATE "bots" SET "scopes" = "scopes" || '{"routines":"read_write"}'::jsonb WHERE NOT ("scopes" ? 'routines');
