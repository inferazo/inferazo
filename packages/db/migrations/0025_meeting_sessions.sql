CREATE TABLE "meeting_sessions" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"created_by" text NOT NULL,
	"url" text NOT NULL,
	"platform" text NOT NULL,
	"title" text NOT NULL,
	"source" text DEFAULT 'link' NOT NULL,
	"event_id" text,
	"starts_at" timestamp with time zone,
	"status" text DEFAULT 'queued' NOT NULL,
	"participants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scribe_note_id" text,
	"error" text,
	"joined_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_sessions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "meeting_sessions_event_unique" UNIQUE("tenant_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "meeting_sessions" ADD CONSTRAINT "meeting_sessions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meeting_sessions_status_idx" ON "meeting_sessions" USING btree ("tenant_id","status");