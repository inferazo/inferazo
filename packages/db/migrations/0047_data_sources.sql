CREATE TABLE "data_questions" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"source_id" text NOT NULL,
	"created_by" text NOT NULL,
	"title" text NOT NULL,
	"question" text NOT NULL,
	"sql" text NOT NULL,
	"page_id" text,
	"cron" text,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_rows" integer,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_questions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "data_sources" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_enc" text,
	"tables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tables_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"workspace" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_sources_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "data_questions" ADD CONSTRAINT "data_questions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_questions" ADD CONSTRAINT "data_questions_tenant_id_source_id_data_sources_tenant_id_id_fk" FOREIGN KEY ("tenant_id","source_id") REFERENCES "public"."data_sources"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "data_questions_due_idx" ON "data_questions" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "data_sources_owner_idx" ON "data_sources" USING btree ("tenant_id","created_by");