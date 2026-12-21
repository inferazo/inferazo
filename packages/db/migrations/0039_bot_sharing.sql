ALTER TABLE "bots" ADD COLUMN "access" jsonb DEFAULT '{"mode":"everyone"}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "conversations" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "thinking" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "profile" text DEFAULT '' NOT NULL;