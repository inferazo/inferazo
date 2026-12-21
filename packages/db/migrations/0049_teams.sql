CREATE TABLE "team_handoffs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"parent_run_id" text NOT NULL,
	"child_run_id" text NOT NULL,
	"from_bot_id" text NOT NULL,
	"to_bot_id" text NOT NULL,
	"instruction" text NOT NULL,
	"depth" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" text,
	"wait_call_id" text,
	"collected" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "team_handoffs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "department" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "team_role" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "lead_bot_id" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "coordinator" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "team_handoffs" ADD CONSTRAINT "team_handoffs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_handoffs" ADD CONSTRAINT "team_handoffs_tenant_id_parent_run_id_bot_runs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","parent_run_id") REFERENCES "public"."bot_runs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_handoffs_parent_idx" ON "team_handoffs" USING btree ("tenant_id","parent_run_id");--> statement-breakpoint
CREATE INDEX "team_handoffs_child_idx" ON "team_handoffs" USING btree ("tenant_id","child_run_id");