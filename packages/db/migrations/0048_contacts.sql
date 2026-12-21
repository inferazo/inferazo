CREATE TABLE "contact_imports" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"space_id" text DEFAULT nullif(current_setting('app.space_id', true), '') NOT NULL,
	"source" text NOT NULL,
	"source_label" text NOT NULL,
	"rows" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"merged" integer DEFAULT 0 NOT NULL,
	"requested_by" text NOT NULL,
	"requested_by_label" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_imports_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"space_id" text DEFAULT nullif(current_setting('app.space_id', true), '') NOT NULL,
	"kind" text DEFAULT 'person' NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"company" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_by" text NOT NULL,
	"created_by_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "space_id" text;--> statement-breakpoint
-- Cards from before spaces go to their workspace's General space.
UPDATE "tasks" x SET "space_id" = s."id" FROM "spaces" s WHERE s."tenant_id" = x."tenant_id" AND s."kind" = 'general';--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "space_id" SET DEFAULT nullif(current_setting('app.space_id', true), '');--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "space_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "contact_imports" ADD CONSTRAINT "contact_imports_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "contact_imports_status_idx" ON "contact_imports" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "contact_imports_space_idx" ON "contact_imports" USING btree ("tenant_id","space_id");--> statement-breakpoint
CREATE UNIQUE INDEX "contacts_space_email_idx" ON "contacts" USING btree ("tenant_id","space_id","email");--> statement-breakpoint
CREATE INDEX "contacts_space_idx" ON "contacts" USING btree ("tenant_id","space_id");--> statement-breakpoint
CREATE INDEX "contacts_name_idx" ON "contacts" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE INDEX "tasks_space_idx" ON "tasks" USING btree ("tenant_id","space_id");--> statement-breakpoint
-- A row made outside any space (a system task) goes to the General space, as for the other space-owned tables.
CREATE TRIGGER "tasks_fill_space" BEFORE INSERT ON "tasks" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "contacts_fill_space" BEFORE INSERT ON "contacts" FOR EACH ROW EXECUTE FUNCTION fill_space_id();--> statement-breakpoint
CREATE TRIGGER "contact_imports_fill_space" BEFORE INSERT ON "contact_imports" FOR EACH ROW EXECUTE FUNCTION fill_space_id();
