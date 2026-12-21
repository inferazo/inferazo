CREATE TABLE "approval_rules" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"bot_id" text,
	"kind" text NOT NULL,
	"text" text,
	"tool" text,
	"conditions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"suggested_by_bot_id" text,
	"evidence" integer,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_rules_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "approval_mode" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "approval_model" text;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "approval_source_id" text;--> statement-breakpoint
ALTER TABLE "bot_approvals" ADD COLUMN "review_reason" text;--> statement-breakpoint
ALTER TABLE "bot_approvals" ADD COLUMN "edited_args" jsonb;--> statement-breakpoint
ALTER TABLE "bot_steps" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
ALTER TABLE "bot_steps" ADD COLUMN "review_reason" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "approval_mode" text;--> statement-breakpoint
ALTER TABLE "approval_rules" ADD CONSTRAINT "approval_rules_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_rules_status_idx" ON "approval_rules" USING btree ("tenant_id","status");