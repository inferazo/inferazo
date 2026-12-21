CREATE TABLE "trigger_events" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"routine_id" text NOT NULL,
	"status" text NOT NULL,
	"summary" text NOT NULL,
	"run_id" text,
	"ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trigger_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "deliver" text DEFAULT 'room' NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "hook_token_hash" text;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "hook_secret_enc" text;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "state" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "last_fired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trigger_events" ADD CONSTRAINT "trigger_events_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger_events" ADD CONSTRAINT "trigger_events_tenant_id_routine_id_routines_tenant_id_id_fk" FOREIGN KEY ("tenant_id","routine_id") REFERENCES "public"."routines"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trigger_events_routine_idx" ON "trigger_events" USING btree ("tenant_id","routine_id","created_at");--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_hook_unique" UNIQUE("hook_token_hash");