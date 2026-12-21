CREATE TABLE "content_encryption" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"provider" text DEFAULT 'local' NOT NULL,
	"byok" jsonb,
	"byok_token_enc" text,
	"kek_rotated_at" timestamp with time zone,
	"dek_rotated_at" timestamp with time zone,
	"encrypted_at" timestamp with time zone,
	"migrate_pending" boolean DEFAULT false NOT NULL,
	"job" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_keys" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"scope" text DEFAULT 'workspace' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"wrapped" text,
	"kek_provider" text NOT NULL,
	"kek_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rewrapped_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"destroyed_at" timestamp with time zone,
	CONSTRAINT "content_keys_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
DROP INDEX "room_messages_fts_idx";--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "content_idx" "tsvector";--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "body_idx" "tsvector";--> statement-breakpoint
ALTER TABLE "content_encryption" ADD CONSTRAINT "content_encryption_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_keys" ADD CONSTRAINT "content_keys_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "content_keys_one_active" ON "content_keys" USING btree ("tenant_id","scope") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "content_keys_status_idx" ON "content_keys" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "messages_content_idx" ON "messages" USING gin ("content_idx");--> statement-breakpoint
CREATE INDEX "room_messages_body_idx" ON "room_messages" USING gin ("body_idx");--> statement-breakpoint
-- Workspaces that existed before content encryption: their data is not encrypted yet. They stay as they are until an
-- admin chooses "Encrypt existing data" (after a backup), or the hosted service migrates them
-- (CONTENT_ENCRYPTION_AUTO_MIGRATE=1). Workspaces made from now on are encrypted from the start.
INSERT INTO "content_encryption" ("tenant_id", "enabled", "provider", "migrate_pending")
SELECT "id", false, 'local', true FROM "organization" ON CONFLICT DO NOTHING;--> statement-breakpoint
-- The search index of messages written before this change, in its plain form (content-crypto.ts searchVector without a
-- key: every word's prefixes of 2 to 12 letters). Encrypting a workspace replaces it with the hashed form.
CREATE OR REPLACE FUNCTION iz_plain_search_vector(t text) RETURNS tsvector LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_to_tsvector(array_agg(DISTINCT left(w, n))), ''::tsvector)
  FROM regexp_split_to_table(lower(normalize(coalesce(t, ''), NFKC)), '[^[:alnum:]]+') AS w,
       generate_series(2, least(length(w), 12)) AS n
  WHERE length(w) >= 2
$$;--> statement-breakpoint
UPDATE "room_messages" SET "body_idx" = iz_plain_search_vector("body") WHERE "body" <> '' AND "body" NOT LIKE 'e1:%';--> statement-breakpoint
UPDATE "messages" SET "content_idx" = iz_plain_search_vector("content") WHERE "content" <> '' AND "content" NOT LIKE 'e1:%';--> statement-breakpoint
-- A changed text makes its index stale: clear it unless the same update wrote a new one (the app fills it again).
CREATE OR REPLACE FUNCTION iz_reset_room_message_idx() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.body IS DISTINCT FROM OLD.body AND NEW.body_idx IS NOT DISTINCT FROM OLD.body_idx THEN NEW.body_idx := NULL; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER room_messages_reset_idx BEFORE UPDATE ON "room_messages" FOR EACH ROW EXECUTE FUNCTION iz_reset_room_message_idx();--> statement-breakpoint
CREATE OR REPLACE FUNCTION iz_reset_message_idx() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.content IS DISTINCT FROM OLD.content AND NEW.content_idx IS NOT DISTINCT FROM OLD.content_idx THEN NEW.content_idx := NULL; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_reset_idx BEFORE UPDATE ON "messages" FOR EACH ROW EXECUTE FUNCTION iz_reset_message_idx();
