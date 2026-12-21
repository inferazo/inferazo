ALTER TABLE "tenant_settings" ADD COLUMN "bot_web_search" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "web_search" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "team_handoffs" ADD COLUMN "kind" text DEFAULT 'delegate' NOT NULL;