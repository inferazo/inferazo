CREATE TABLE "space_members" (
	"tenant_id" text NOT NULL,
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"added_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_members_tenant_id_space_id_user_id_pk" PRIMARY KEY("tenant_id","space_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "space_shares" (
	"tenant_id" text NOT NULL,
	"space_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"from_space_id" text NOT NULL,
	"shared_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_shares_tenant_id_space_id_resource_type_resource_id_pk" PRIMARY KEY("tenant_id","space_id","resource_type","resource_id")
);
--> statement-breakpoint
CREATE TABLE "spaces" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'team' NOT NULL,
	"description" text,
	"color" text,
	"archived_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spaces_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "spaces_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "computers" DROP CONSTRAINT "computers_name_unique";--> statement-breakpoint
ALTER TABLE "bots" DROP CONSTRAINT "bots_tenant_id_name_unique";--> statement-breakpoint
ALTER TABLE "rooms" DROP CONSTRAINT "rooms_tenant_id_slug_unique";--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "bot_runs" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_shares" ADD CONSTRAINT "space_shares_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_members_user_idx" ON "space_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "space_shares_resource_idx" ON "space_shares" USING btree ("tenant_id","resource_type","resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "spaces_name_unique" ON "spaces" USING btree ("tenant_id","name") WHERE kind <> 'private';--> statement-breakpoint
-- Every workspace gets its General space; every member joins it (owners and admins as its managers).
INSERT INTO "spaces" ("id", "tenant_id", "name", "kind", "created_at")
  SELECT gen_random_uuid()::text, o."id", 'General', 'general', now() FROM "organization" o;--> statement-breakpoint
INSERT INTO "space_members" ("tenant_id", "space_id", "user_id", "role")
  SELECT m."organization_id", s."id", m."user_id", CASE WHEN m."role" IN ('owner', 'admin') THEN 'manager' ELSE 'member' END
  FROM "member" m JOIN "spaces" s ON s."tenant_id" = m."organization_id" AND s."kind" = 'general'
  ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "chats" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "chats" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "chats" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "chats_space_idx" ON "chats" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "computers" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "computers" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "computers" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "computers_space_idx" ON "computers" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "documents" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "documents_space_idx" ON "documents" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "bot_runs" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "bot_runs" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "bot_runs" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "bot_runs_space_idx" ON "bot_runs" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "bots" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "bots" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "bots" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "bots_space_idx" ON "bots" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "rooms" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "rooms" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "rooms" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "rooms_space_idx" ON "rooms" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "routines" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "routines" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "routines" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "routines_space_idx" ON "routines" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "docs" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "docs" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "docs" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "docs_space_idx" ON "docs" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "memories" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "memories" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "memories" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "memories_space_idx" ON "memories" USING btree ("tenant_id","space_id");--> statement-breakpoint
UPDATE "pages" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "pages" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "pages" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "pages_space_idx" ON "pages" USING btree ("tenant_id","space_id");--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_name_unique" UNIQUE("tenant_id","space_id","name");--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_space_name_unique" UNIQUE("tenant_id","space_id","name");--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_space_slug_unique" UNIQUE("tenant_id","space_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "spaces_one_general" ON "spaces" ("tenant_id") WHERE "kind" = 'general';--> statement-breakpoint
-- RLS helpers (policies in src/rls.sql). app.space_ids empty = a system task, not limited to a space.
CREATE OR REPLACE FUNCTION space_unscoped() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.space_ids', true), '') = ''
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION space_ok(sid text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.space_ids', true), '') = ''
      OR sid = ANY (string_to_array(current_setting('app.space_ids', true), ','))
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION space_shared(rtype text, rid text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM space_shares s
    WHERE s.tenant_id = current_setting('app.tenant_id', true) AND s.resource_type = rtype AND s.resource_id = rid
      AND s.space_id = ANY (string_to_array(current_setting('app.space_ids', true), ',')))
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION general_space_id(tid text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT id FROM spaces WHERE tenant_id = tid AND kind = 'general' LIMIT 1
$$;--> statement-breakpoint
-- A row written by a system task (no current space) goes to its natural space: a run to its room's or bot's space,
-- a bot's room, routine, memory, page, doc or computer to the bot's space; anything else to General.
CREATE OR REPLACE FUNCTION fill_space_id() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bid text;
BEGIN
  IF NEW.space_id IS NOT NULL AND NEW.space_id <> '' THEN RETURN NEW; END IF;
  NEW.space_id := NULL;
  IF TG_TABLE_NAME = 'bot_runs' THEN
    IF NEW.room_id IS NOT NULL THEN
      SELECT r.space_id INTO NEW.space_id FROM rooms r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.room_id;
    END IF;
    bid := NEW.bot_id;
  ELSIF TG_TABLE_NAME = 'rooms' THEN bid := NEW.dm_bot_id;
  ELSIF TG_TABLE_NAME IN ('routines', 'pages', 'computers') THEN bid := NEW.bot_id;
  ELSIF TG_TABLE_NAME = 'memories' THEN
    IF NEW.owner_type = 'bot' THEN bid := NEW.owner_id; END IF;
  ELSIF TG_TABLE_NAME = 'docs' THEN
    IF NEW.created_by LIKE 'bot:%' THEN bid := substr(NEW.created_by, 5); END IF;
  END IF;
  IF NEW.space_id IS NULL AND bid IS NOT NULL THEN
    SELECT b.space_id INTO NEW.space_id FROM bots b WHERE b.tenant_id = NEW.tenant_id AND b.id = bid;
  END IF;
  IF NEW.space_id IS NULL THEN NEW.space_id := general_space_id(NEW.tenant_id); END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "chats_fill_space" BEFORE INSERT ON "chats" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "computers_fill_space" BEFORE INSERT ON "computers" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "documents_fill_space" BEFORE INSERT ON "documents" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "bot_runs_fill_space" BEFORE INSERT ON "bot_runs" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "bots_fill_space" BEFORE INSERT ON "bots" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "rooms_fill_space" BEFORE INSERT ON "rooms" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "routines_fill_space" BEFORE INSERT ON "routines" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "docs_fill_space" BEFORE INSERT ON "docs" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "memories_fill_space" BEFORE INSERT ON "memories" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "pages_fill_space" BEFORE INSERT ON "pages" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
-- A new workspace gets its General space; a new member joins it; a member who leaves leaves every space.
CREATE OR REPLACE FUNCTION org_general_space() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev text := current_setting('app.tenant_id', true);
BEGIN
  PERFORM set_config('app.tenant_id', NEW.id, true);
  INSERT INTO spaces (id, tenant_id, name, kind) VALUES (gen_random_uuid()::text, NEW.id, 'General', 'general')
    ON CONFLICT DO NOTHING;
  PERFORM set_config('app.tenant_id', coalesce(prev, ''), true);
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "organization_general_space" AFTER INSERT ON "organization" FOR EACH ROW EXECUTE FUNCTION org_general_space();--> statement-breakpoint
CREATE OR REPLACE FUNCTION member_spaces() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev text := current_setting('app.tenant_id', true);
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM set_config('app.tenant_id', NEW.organization_id, true);
    INSERT INTO space_members (tenant_id, space_id, user_id, role)
      SELECT NEW.organization_id, s.id, NEW.user_id, CASE WHEN NEW.role IN ('owner', 'admin') THEN 'manager' ELSE 'member' END
      FROM spaces s WHERE s.tenant_id = NEW.organization_id AND s.kind = 'general'
      ON CONFLICT DO NOTHING;
  ELSE
    PERFORM set_config('app.tenant_id', OLD.organization_id, true);
    DELETE FROM space_members WHERE tenant_id = OLD.organization_id AND user_id = OLD.user_id;
  END IF;
  PERFORM set_config('app.tenant_id', coalesce(prev, ''), true);
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "member_spaces" AFTER INSERT OR DELETE ON "member" FOR EACH ROW EXECUTE FUNCTION member_spaces();
