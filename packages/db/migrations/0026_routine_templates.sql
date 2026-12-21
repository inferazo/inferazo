ALTER TABLE "tenant_settings" ADD COLUMN "routines_paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "template_id" text;