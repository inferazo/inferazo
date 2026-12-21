CREATE TABLE "computer_logins" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"site" text NOT NULL,
	"kind" text NOT NULL,
	"secret_enc" text NOT NULL,
	"login_url" text,
	"auto_submit" boolean DEFAULT false NOT NULL,
	"items" integer DEFAULT 0 NOT NULL,
	"saved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "computer_logins_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "computer_logins_bot_site_kind" UNIQUE("tenant_id","bot_id","site","kind")
);
--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD COLUMN "needs" text;--> statement-breakpoint
ALTER TABLE "computer_logins" ADD CONSTRAINT "computer_logins_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;