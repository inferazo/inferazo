ALTER TABLE "tenant_settings" ADD COLUMN "members_save_logins" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "members_approve_computer" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "members_use_cards" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "bots_sign_in_without_asking" boolean DEFAULT true NOT NULL;