CREATE TABLE "form_requests" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"source" text NOT NULL,
	"bot_id" text,
	"run_id" text,
	"tool_call_id" text,
	"room_id" text,
	"session_id" text,
	"for_user_id" text,
	"title" text NOT NULL,
	"fields" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"values_enc" text,
	"answered" boolean DEFAULT false NOT NULL,
	"filled_by" text,
	"filled_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "form_requests_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "form_requests_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "form_id" text;--> statement-breakpoint
ALTER TABLE "form_requests" ADD CONSTRAINT "form_requests_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "form_requests_status_idx" ON "form_requests" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "form_requests_run_idx" ON "form_requests" USING btree ("tenant_id","run_id");