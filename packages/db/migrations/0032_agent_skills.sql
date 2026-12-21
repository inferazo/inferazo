CREATE TABLE "bot_skill_switches" (
	"tenant_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"skill_key" text NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_skill_switches_tenant_id_bot_id_skill_key_pk" PRIMARY KEY("tenant_id","bot_id","skill_key")
);
--> statement-breakpoint
CREATE TABLE "skills" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"scope" text NOT NULL,
	"owner_user_id" text,
	"bot_id" text,
	"pack_id" text,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"body" text NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"origin" jsonb DEFAULT '{"kind":"manual"}'::jsonb NOT NULL,
	"scan" jsonb DEFAULT '{"scripts":[],"warnings":[]}'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skills_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "bot_skill_switches" ADD CONSTRAINT "bot_skill_switches_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_skill_switches" ADD CONSTRAINT "bot_skill_switches_tenant_id_bot_id_bots_tenant_id_id_fk" FOREIGN KEY ("tenant_id","bot_id") REFERENCES "public"."bots"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_tenant_id_bot_id_bots_tenant_id_id_fk" FOREIGN KEY ("tenant_id","bot_id") REFERENCES "public"."bots"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "skills_scope_idx" ON "skills" USING btree ("tenant_id","scope");