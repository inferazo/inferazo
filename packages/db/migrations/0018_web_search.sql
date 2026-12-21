ALTER TABLE "tenant_settings" ADD COLUMN "allow_web_search" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "web_search_url" text;