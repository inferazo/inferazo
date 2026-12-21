ALTER TABLE "vault_items" DROP CONSTRAINT "vault_items_name_idx";--> statement-breakpoint
ALTER TABLE "data_sources" ADD COLUMN "space_id" text;--> statement-breakpoint
-- Existing rows move into their workspace's General space.
UPDATE "data_sources" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "data_sources" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "data_sources" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "space_id" text;--> statement-breakpoint
-- Existing rows move into their workspace's General space.
UPDATE "vault_items" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "vault_items" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "vault_items" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "data_sources_space_idx" ON "data_sources" USING btree ("tenant_id","space_id");--> statement-breakpoint
CREATE INDEX "vault_items_space_idx" ON "vault_items" USING btree ("tenant_id","space_id");--> statement-breakpoint
ALTER TABLE "vault_items" ADD CONSTRAINT "vault_items_name_idx" UNIQUE NULLS NOT DISTINCT("tenant_id","space_id","owner_id","name");
