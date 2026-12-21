ALTER TABLE "tenant_settings" ADD COLUMN "admins_read_bot_dms" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "avatar" jsonb;--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "attachments" jsonb;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "kind" text DEFAULT 'room' NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "dm_user_id" text;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "dm_bot_id" text;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "read_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "prefs" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_tenant_id_dm_bot_id_bots_tenant_id_id_fk" FOREIGN KEY ("tenant_id","dm_bot_id") REFERENCES "public"."bots"("tenant_id","id") ON DELETE cascade ON UPDATE no action;