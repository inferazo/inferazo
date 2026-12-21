ALTER TABLE "messages" ADD COLUMN "fallback_note" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "check" jsonb;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "model_fallbacks" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "checker_model" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "checker_model" text;--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "check" jsonb;