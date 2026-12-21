CREATE TABLE "doc_comments" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"doc_id" text NOT NULL,
	"quote" text,
	"body" text NOT NULL,
	"author_id" text NOT NULL,
	"author_label" text,
	"resolved" boolean DEFAULT false NOT NULL,
	"resolved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_comments_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "doc_files" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"doc_id" text,
	"title" text NOT NULL,
	"format" text NOT NULL,
	"filename" text NOT NULL,
	"storage_key" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"spec" jsonb,
	"created_by" text NOT NULL,
	"created_by_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_files_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "doc_suggestions" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"doc_id" text NOT NULL,
	"base_version" integer NOT NULL,
	"instruction" text NOT NULL,
	"changes" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_by" text NOT NULL,
	"created_by_label" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_suggestions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "doc_versions" (
	"tenant_id" text NOT NULL,
	"doc_id" text NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"saved_by" text NOT NULL,
	"saved_by_label" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_versions_tenant_id_doc_id_version_pk" PRIMARY KEY("tenant_id","doc_id","version")
);
--> statement-breakpoint
CREATE TABLE "docs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"workspace_can_edit" boolean DEFAULT true NOT NULL,
	"created_by" text NOT NULL,
	"created_by_label" text,
	"updated_by" text,
	"updated_by_label" text,
	"indexed_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "docs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "doc_brand" jsonb;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_tenant_id_doc_id_docs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","doc_id") REFERENCES "public"."docs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_files" ADD CONSTRAINT "doc_files_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_suggestions" ADD CONSTRAINT "doc_suggestions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_suggestions" ADD CONSTRAINT "doc_suggestions_tenant_id_doc_id_docs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","doc_id") REFERENCES "public"."docs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD CONSTRAINT "doc_versions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD CONSTRAINT "doc_versions_tenant_id_doc_id_docs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","doc_id") REFERENCES "public"."docs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "doc_comments_doc_idx" ON "doc_comments" USING btree ("tenant_id","doc_id");--> statement-breakpoint
CREATE INDEX "doc_files_created_idx" ON "doc_files" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "doc_suggestions_doc_idx" ON "doc_suggestions" USING btree ("tenant_id","doc_id");--> statement-breakpoint
CREATE INDEX "docs_updated_idx" ON "docs" USING btree ("tenant_id","updated_at");