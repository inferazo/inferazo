CREATE TABLE "scribe_templates" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"instructions" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scribe_templates_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "scribe_notes" ADD COLUMN "template" text DEFAULT 'clinical' NOT NULL;--> statement-breakpoint
ALTER TABLE "scribe_notes" ADD COLUMN "sections" jsonb;--> statement-breakpoint
ALTER TABLE "scribe_notes" ADD COLUMN "segments" jsonb;--> statement-breakpoint
ALTER TABLE "scribe_notes" ADD COLUMN "checked_by" text;--> statement-breakpoint
ALTER TABLE "scribe_notes" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scribe_templates" ADD CONSTRAINT "scribe_templates_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Notes approved before the "I checked this note" box count as checked by whoever approved them.
UPDATE "scribe_notes" SET "checked_at" = "approved_at", "checked_by" = "approved_by" WHERE "status" = 'approved';
