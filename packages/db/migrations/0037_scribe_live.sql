CREATE TABLE "scribe_live_sessions" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"created_by" text NOT NULL,
	"title" text NOT NULL,
	"template" text NOT NULL,
	"mime" text NOT NULL,
	"chunks_done" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"live_text" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"live_off" text,
	"note_id" text,
	"consent_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scribe_live_sessions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "scribe_live_sessions" ADD CONSTRAINT "scribe_live_sessions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scribe_live_user_idx" ON "scribe_live_sessions" USING btree ("tenant_id","created_by");