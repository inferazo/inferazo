CREATE TABLE "bot_send_counts" (
	"tenant_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"channel" text NOT NULL,
	"day" text NOT NULL,
	"target" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_send_counts_tenant_id_bot_id_channel_day_target_pk" PRIMARY KEY("tenant_id","bot_id","channel","day","target")
);
--> statement-breakpoint
ALTER TABLE "bot_send_counts" ADD CONSTRAINT "bot_send_counts_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;