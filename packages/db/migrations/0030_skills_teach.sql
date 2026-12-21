CREATE TABLE "bot_skills" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"bot_id" text,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" text DEFAULT 'skill' NOT NULL,
	"domains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"start_url" text,
	"skill_md" text NOT NULL,
	"allowed" text DEFAULT 'read_only' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"source" text DEFAULT 'admin' NOT NULL,
	"pack_id" text,
	"session_id" text,
	"last_verified_at" timestamp with time zone,
	"last_check_at" timestamp with time zone,
	"last_check" jsonb,
	"next_check_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_skills_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "mode" text DEFAULT 'task' NOT NULL;--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "skill_id" text;--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "teach" jsonb;--> statement-breakpoint
ALTER TABLE "bot_skills" ADD CONSTRAINT "bot_skills_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_skills_bot" ON "bot_skills" USING btree ("tenant_id","bot_id");--> statement-breakpoint
CREATE INDEX "bot_skills_next_check" ON "bot_skills" USING btree ("next_check_at");