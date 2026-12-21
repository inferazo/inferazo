CREATE TABLE "bot_calls" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"room_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"user_id" text NOT NULL,
	"title" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"seconds" integer,
	"turns" integer DEFAULT 0 NOT NULL,
	"feedback" text,
	"followup_run_id" text,
	CONSTRAINT "bot_calls_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "room_messages" ADD COLUMN "call_id" text;--> statement-breakpoint
ALTER TABLE "bot_calls" ADD CONSTRAINT "bot_calls_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_calls" ADD CONSTRAINT "bot_calls_tenant_id_room_id_rooms_tenant_id_id_fk" FOREIGN KEY ("tenant_id","room_id") REFERENCES "public"."rooms"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_calls_room_idx" ON "bot_calls" USING btree ("tenant_id","room_id","started_at");--> statement-breakpoint
CREATE INDEX "bot_calls_followup_idx" ON "bot_calls" USING btree ("tenant_id","followup_run_id");