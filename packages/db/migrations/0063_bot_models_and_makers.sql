ALTER TABLE "tenant_settings" ADD COLUMN "bot_creators" text DEFAULT 'everyone' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "member_bot_models" jsonb;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "backup_model" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "editors" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "model" text;--> statement-breakpoint
-- Workspaces that existed before members could make bots keep "admins only" until an admin chooses; new ones start at everyone.
UPDATE "tenant_settings" SET "bot_creators" = 'admins';
