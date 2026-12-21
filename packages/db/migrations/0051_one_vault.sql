ALTER TABLE "vault_items" ADD COLUMN "site" text;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "login_url" text;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "auto_submit" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "linked" text;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "legacy_bot_id" text;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "display" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
-- One vault: saved passwords and password-manager links of agent computers (computer_logins, one row per bot and site)
-- become Logins in the vault (kind 'login'), shared with that bot. The sealed blob moves as it is (SQL cannot re-seal
-- it): legacy_bot_id says to open it with the computer-login key and its old binding. A site with logins for several
-- bots in one space gets one item per bot, named "<site> (<bot>)". A row whose name is already taken in its space stays
-- in computer_logins, where sign-in still finds it. Saved browser sessions and password-manager connections stay.
INSERT INTO "vault_items" ("id", "tenant_id", "space_id", "kind", "name", "secret_enc", "fields", "bot_ids", "use_in",
    "sites", "created_by", "created_by_email", "source", "site", "login_url", "auto_submit", "linked", "legacy_bot_id",
    "last_used_at", "created_at", "updated_at")
  SELECT cl."id", cl."tenant_id", b."space_id", 'login',
    CASE WHEN count(*) OVER (PARTITION BY cl."tenant_id", b."space_id", cl."site") = 1 THEN cl."site"
      ELSE cl."site" || ' (' || b."name" || CASE WHEN cl."kind" = 'vault_item' THEN ', password manager' ELSE '' END || ')'
    END,
    cl."secret_enc", '[]'::jsonb, jsonb_build_array(cl."bot_id"), '[]'::jsonb, jsonb_build_array(cl."site"),
    coalesce(cl."saved_by", 'migration'), cl."saved_by",
    CASE WHEN cl."kind" = 'vault_item' THEN 'password_manager' ELSE 'computer_login' END,
    cl."site", cl."login_url", cl."auto_submit",
    CASE WHEN cl."kind" = 'vault_item' THEN 'password_manager' END,
    cl."bot_id", cl."last_used_at", cl."created_at", now()
  FROM "computer_logins" cl
  JOIN "bots" b ON b."tenant_id" = cl."tenant_id" AND b."id" = cl."bot_id"
  WHERE cl."kind" IN ('password', 'vault_item')
  ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "computer_logins" cl USING "vault_items" v
  WHERE v."tenant_id" = cl."tenant_id" AND v."id" = cl."id" AND v."kind" = 'login' AND v."legacy_bot_id" = cl."bot_id"
    AND cl."kind" IN ('password', 'vault_item');
