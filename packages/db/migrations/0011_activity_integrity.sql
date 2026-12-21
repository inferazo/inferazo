CREATE TABLE "activity_chain" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"last_hash" text DEFAULT '' NOT NULL,
	"purged_through_seq" bigint DEFAULT 0 NOT NULL,
	"purged_through_hash" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "activity_forward_state" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"cursor_seq" bigint DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"sent_count" bigint DEFAULT 0 NOT NULL,
	"dead_letter_count" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "prev_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "activity_retention_days" integer;--> statement-breakpoint
ALTER TABLE "activity_chain" ADD CONSTRAINT "activity_chain_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_forward_state" ADD CONSTRAINT "activity_forward_state_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Activity log integrity (append-only + hash chain). activity_hash() is the one definition of a row's hash: sha256
-- over the previous row's hash followed by the row's fields as a JSON array (jsonb text is canonical: key order and
-- spacing are fixed; the time is in whole microseconds since 1970, so the session time zone does not matter).
CREATE OR REPLACE FUNCTION activity_hash(r activity_log) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT encode(sha256(convert_to(coalesce(r.prev_hash, '') || jsonb_build_array(
    r.tenant_id, r.seq, r.id, r.actor_id, r.actor_email, r.action, r.target_type, r.target_id, r.detail, r.model,
    r.prompt_tokens, r.completion_tokens, r.cost_usd::text, r.prompt_text,
    (extract(epoch FROM r.created_at) * 1000000)::bigint
  )::text, 'UTF8')), 'hex');
$$;
--> statement-breakpoint
-- Rows written before this migration join the chain in the order they were written.
DO $$
DECLARE r activity_log; t text; n bigint; h text;
BEGIN
  FOR t IN SELECT DISTINCT tenant_id FROM activity_log LOOP
    n := 0; h := '';
    FOR r IN SELECT * FROM activity_log WHERE tenant_id = t ORDER BY created_at, id LOOP
      n := n + 1;
      r.seq := n; r.prev_hash := h;
      h := activity_hash(r);
      UPDATE activity_log SET seq = n, prev_hash = r.prev_hash, hash = h WHERE tenant_id = t AND id = r.id;
    END LOOP;
    INSERT INTO activity_chain (tenant_id, last_seq, last_hash) VALUES (t, n, h);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_seq_unique" UNIQUE("tenant_id","seq");
--> statement-breakpoint
-- Every new row is linked to the chain here, whatever the inserting code passed for seq/prev_hash/hash. The chain
-- head row is locked (FOR UPDATE) until the inserting transaction ends, so one tenant's rows get gap-free numbers in
-- commit order. SECURITY DEFINER: the app role has no grant on activity_chain.
CREATE OR REPLACE FUNCTION activity_chain_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c activity_chain;
BEGIN
  INSERT INTO activity_chain (tenant_id) VALUES (NEW.tenant_id) ON CONFLICT (tenant_id) DO NOTHING;
  SELECT * INTO c FROM activity_chain WHERE tenant_id = NEW.tenant_id FOR UPDATE;
  NEW.seq := c.last_seq + 1;
  NEW.prev_hash := c.last_hash;
  NEW.hash := activity_hash(NEW);
  UPDATE activity_chain SET last_seq = NEW.seq, last_hash = NEW.hash WHERE tenant_id = NEW.tenant_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER activity_chain_link BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION activity_chain_link();
--> statement-breakpoint
-- Append-only, for every role (the app role also has no UPDATE/DELETE grant; see migrate.ts). A row may be deleted
-- only by purge_activity_log() (which sets inferazo.activity_purge for its own transaction) or when its workspace is
-- deleted (the organization cascade).
CREATE OR REPLACE FUNCTION activity_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'activity_log is append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(current_setting('inferazo.activity_purge', true), '') = 'on'
     OR NOT EXISTS (SELECT 1 FROM organization o WHERE o.id = OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'activity_log is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
--> statement-breakpoint
CREATE TRIGGER activity_append_only BEFORE UPDATE OR DELETE ON activity_log FOR EACH ROW EXECUTE FUNCTION activity_append_only();
--> statement-breakpoint
CREATE TRIGGER activity_no_truncate BEFORE TRUNCATE ON activity_log FOR EACH STATEMENT EXECUTE FUNCTION activity_append_only();
