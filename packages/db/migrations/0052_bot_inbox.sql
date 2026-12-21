ALTER TABLE "bot_addresses" ADD COLUMN "local_part" text;--> statement-breakpoint
ALTER TABLE "bot_addresses" ADD COLUMN "daily_cap" integer DEFAULT 40 NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_addresses" ADD COLUMN "per_recipient_cap" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_addresses" ADD COLUMN "new_recipients" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_addresses" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bot_addresses" ADD COLUMN "paused_reason" text;--> statement-breakpoint
ALTER TABLE "bot_mail" ADD COLUMN "thread_id" text;--> statement-breakpoint
ALTER TABLE "bot_mail" ADD COLUMN "recipients" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_mail" ADD COLUMN "flags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_mail" ADD COLUMN "folder" text;--> statement-breakpoint
CREATE INDEX "bot_mail_thread_idx" ON "bot_mail" USING btree ("tenant_id","bot_id","thread_id");--> statement-breakpoint
CREATE INDEX "bot_mail_message_idx" ON "bot_mail" USING btree ("tenant_id","bot_id","message_id");--> statement-breakpoint
-- Existing mail: an answer joins the thread of the mail it answers; everything else starts its own thread.
UPDATE "bot_mail" SET "thread_id" = "id" WHERE "reply_to_mail_id" IS NULL;--> statement-breakpoint
UPDATE "bot_mail" o SET "thread_id" = coalesce(i."thread_id", o."id") FROM "bot_mail" i WHERE o."reply_to_mail_id" IS NOT NULL AND i."tenant_id" = o."tenant_id" AND i."id" = o."reply_to_mail_id";--> statement-breakpoint
UPDATE "bot_mail" SET "thread_id" = "id" WHERE "thread_id" IS NULL;
