CREATE TABLE "computer_session_steps" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"session_id" text NOT NULL,
	"n" integer NOT NULL,
	"kind" text NOT NULL,
	"tool" text,
	"args" jsonb,
	"thought" text,
	"summary" text NOT NULL,
	"result" text,
	"url" text,
	"thumb" text,
	"approval_id" text,
	"ms" integer,
	"cost_usd" numeric(14, 8),
	"is_error" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "computer_session_steps_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "computer_sessions" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"computer_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"task_key" text,
	"task" text NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"model" text,
	"started_by" text NOT NULL,
	"container_id" text,
	"desk_ip" text,
	"approval_id" text,
	"steps" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(14, 8) DEFAULT 0 NOT NULL,
	"answer" text,
	"check" jsonb,
	"recording_key" text,
	"recording_bytes" integer,
	"error" text,
	"deadline" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "computer_sessions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "computer_session_steps" ADD CONSTRAINT "computer_session_steps_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computer_sessions" ADD CONSTRAINT "computer_sessions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "computer_session_steps_session" ON "computer_session_steps" USING btree ("tenant_id","session_id","n");--> statement-breakpoint
CREATE INDEX "computer_sessions_created" ON "computer_sessions" USING btree ("tenant_id","created_at");