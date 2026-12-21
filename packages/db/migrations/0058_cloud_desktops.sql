CREATE TABLE "cloud_desk_accounts" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"cloud_url" text NOT NULL,
	"link_id" text NOT NULL,
	"token_enc" text NOT NULL,
	"account_name" text NOT NULL,
	"use_cloud" boolean DEFAULT true NOT NULL,
	"keep_sign_ins" boolean DEFAULT false NOT NULL,
	"linked_by" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_desk_links" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "cloud_desk_links_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "cloud_desk_links_token" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "cloud_desk_pair_codes" (
	"tenant_id" text NOT NULL,
	"code_hash" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "cloud_desk_pair_codes_tenant_id_code_hash_pk" PRIMARY KEY("tenant_id","code_hash"),
	CONSTRAINT "cloud_desk_pair_codes_hash" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "cloud_desk_runs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"link_id" text NOT NULL,
	"home_key" text NOT NULL,
	"container_id" text,
	"kind" text DEFAULT 'task' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"sends" integer DEFAULT 0 NOT NULL,
	"bot_check" boolean DEFAULT false NOT NULL,
	"end_reason" text,
	CONSTRAINT "cloud_desk_runs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "cloud_desks_off" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_desk_accounts" ADD CONSTRAINT "cloud_desk_accounts_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_desk_links" ADD CONSTRAINT "cloud_desk_links_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_desk_pair_codes" ADD CONSTRAINT "cloud_desk_pair_codes_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_desk_runs" ADD CONSTRAINT "cloud_desk_runs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cloud_desk_runs_open" ON "cloud_desk_runs" USING btree ("tenant_id","ended_at");--> statement-breakpoint
CREATE INDEX "cloud_desk_runs_link" ON "cloud_desk_runs" USING btree ("tenant_id","link_id");