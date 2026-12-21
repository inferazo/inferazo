CREATE TABLE "create_assets" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"mime" text NOT NULL,
	"bytes" bigint NOT NULL,
	"storage_key" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "create_assets_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "creation_versions" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"creation_id" text NOT NULL,
	"n" integer NOT NULL,
	"ask" text NOT NULL,
	"spec" jsonb,
	"status" text DEFAULT 'queued' NOT NULL,
	"stage" text,
	"error" text,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"took_s" real,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "creation_versions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "creations" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"template" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"current_version" integer DEFAULT 0 NOT NULL,
	"inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"origin" text DEFAULT 'app' NOT NULL,
	"bot_id" text,
	"share_token" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "creations_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "create_assets" ADD CONSTRAINT "create_assets_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "creation_versions" ADD CONSTRAINT "creation_versions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "creations" ADD CONSTRAINT "creations_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "create_assets_time_idx" ON "create_assets" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "creation_versions_of_idx" ON "creation_versions" USING btree ("tenant_id","creation_id","n");--> statement-breakpoint
CREATE INDEX "creation_versions_queue_idx" ON "creation_versions" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "creations_time_idx" ON "creations" USING btree ("tenant_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "creations_share_idx" ON "creations" USING btree ("share_token");