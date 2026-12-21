CREATE TABLE "vault_items" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"secret_enc" text NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bot_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"use_in" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sites" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"owner_id" text,
	"created_by" text NOT NULL,
	"created_by_email" text,
	"source" text DEFAULT 'manual' NOT NULL,
	"use_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vault_items_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "vault_items_name_idx" UNIQUE NULLS NOT DISTINCT("tenant_id","owner_id","name")
);
--> statement-breakpoint
ALTER TABLE "vault_items" ADD CONSTRAINT "vault_items_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vault_items_kind_idx" ON "vault_items" USING btree ("tenant_id","kind");