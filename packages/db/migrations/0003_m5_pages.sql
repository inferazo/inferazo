CREATE TABLE "acceptance_runs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"model" text,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "acceptance_runs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"size_bytes" integer,
	"location" text,
	"manifest" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "backup_runs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "code_events" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"kind" text NOT NULL,
	"author" text,
	"content" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "code_repos" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"provider" text NOT NULL,
	"full_name" text NOT NULL,
	"clone_url" text NOT NULL,
	"api_base" text,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"token_enc" text,
	"token_hint" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_repos_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "code_repos_name_unique" UNIQUE("tenant_id","full_name")
);
--> statement-breakpoint
CREATE TABLE "code_tasks" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"repo_id" text NOT NULL,
	"title" text NOT NULL,
	"prompt" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"branch" text NOT NULL,
	"base_sha" text,
	"diff" text,
	"diff_stats" jsonb,
	"mr_url" text,
	"agent" text DEFAULT 'pi' NOT NULL,
	"model" text,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_tasks_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "computers" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'stopped' NOT NULL,
	"container_id" text,
	"bot_id" text,
	"doing" text,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "computers_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "computers_name_unique" UNIQUE("tenant_id","name")
);
--> statement-breakpoint
CREATE TABLE "feature_settings" (
	"tenant_id" text NOT NULL,
	"feature" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets_enc" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feature_settings_tenant_id_feature_pk" PRIMARY KEY("tenant_id","feature")
);
--> statement-breakpoint
CREATE TABLE "invoice_exports" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"format" text NOT NULL,
	"count" integer NOT NULL,
	"storage_key" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_exports_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"source" text NOT NULL,
	"source_ref" text,
	"filename" text NOT NULL,
	"storage_key" text,
	"mime" text,
	"status" text DEFAULT 'processing' NOT NULL,
	"supplier" text,
	"invoice_no" text,
	"invoice_date" text,
	"due_date" text,
	"currency" text,
	"subtotal" numeric(14, 2),
	"tax" numeric(14, 2),
	"total" numeric(14, 2),
	"category" text,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"duplicate_of" text,
	"text" text,
	"model" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"export_id" text,
	"error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "media_items" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"prompt" text NOT NULL,
	"model" text NOT NULL,
	"size" text,
	"status" text DEFAULT 'running' NOT NULL,
	"storage_key" text,
	"mime" text,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_items_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "pack_installs" (
	"tenant_id" text NOT NULL,
	"pack_id" text NOT NULL,
	"version" text NOT NULL,
	"applied" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"installed_by" text,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pack_installs_tenant_id_pack_id_pk" PRIMARY KEY("tenant_id","pack_id")
);
--> statement-breakpoint
CREATE TABLE "pack_items" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"pack_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pack_items_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "update_bundles" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"version" text NOT NULL,
	"status" text NOT NULL,
	"signature_ok" boolean NOT NULL,
	"key_id" text,
	"notes" text,
	"manifest" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"install_at" timestamp with time zone,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "update_bundles_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "voice_clips" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"voice" text NOT NULL,
	"model" text NOT NULL,
	"speed" numeric(4, 2) DEFAULT 1 NOT NULL,
	"format" text DEFAULT 'mp3' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"storage_key" text,
	"bytes" integer,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_clips_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "acceptance_runs" ADD CONSTRAINT "acceptance_runs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_events" ADD CONSTRAINT "code_events_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_events" ADD CONSTRAINT "code_events_tenant_id_task_id_code_tasks_tenant_id_id_fk" FOREIGN KEY ("tenant_id","task_id") REFERENCES "public"."code_tasks"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_repos" ADD CONSTRAINT "code_repos_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_tasks" ADD CONSTRAINT "code_tasks_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_tasks" ADD CONSTRAINT "code_tasks_tenant_id_repo_id_code_repos_tenant_id_id_fk" FOREIGN KEY ("tenant_id","repo_id") REFERENCES "public"."code_repos"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_settings" ADD CONSTRAINT "feature_settings_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_exports" ADD CONSTRAINT "invoice_exports_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_items" ADD CONSTRAINT "media_items_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_installs" ADD CONSTRAINT "pack_installs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_items" ADD CONSTRAINT "pack_items_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_bundles" ADD CONSTRAINT "update_bundles_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_clips" ADD CONSTRAINT "voice_clips_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backup_runs_time_idx" ON "backup_runs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "code_events_task_idx" ON "code_events" USING btree ("tenant_id","task_id","created_at");--> statement-breakpoint
CREATE INDEX "invoices_status_idx" ON "invoices" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "media_time_idx" ON "media_items" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "pack_items_pack_idx" ON "pack_items" USING btree ("tenant_id","pack_id");--> statement-breakpoint
CREATE INDEX "voice_time_idx" ON "voice_clips" USING btree ("tenant_id","created_at");