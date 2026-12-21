CREATE TABLE "library_files" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"mime" text NOT NULL,
	"type" text,
	"bytes" bigint NOT NULL,
	"storage_key" text NOT NULL,
	"source" text NOT NULL,
	"session_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_files_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "downloads" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "requests" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "files_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "library_files" ADD CONSTRAINT "library_files_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_files_created" ON "library_files" USING btree ("tenant_id","created_at");