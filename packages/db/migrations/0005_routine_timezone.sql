ALTER TABLE "routines" ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;--> statement-breakpoint
-- Bots that reach nothing can only say "I don't have any tools": give them the built-in read-only workspace
-- documents tool, which new bots get by default.
UPDATE "bots" SET "scopes" = '{"workspace":"read"}'::jsonb WHERE "scopes" = '{}'::jsonb;
