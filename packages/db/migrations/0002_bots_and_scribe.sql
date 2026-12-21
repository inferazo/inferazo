CREATE TABLE "bot_approvals" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"run_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"room_id" text,
	"tool_call_id" text NOT NULL,
	"tool" text NOT NULL,
	"effect" text NOT NULL,
	"args" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"result" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_approvals_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "bot_approvals_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "bot_jobs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"locked_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_jobs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "bot_runs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"routine_id" text,
	"room_id" text,
	"trigger" text NOT NULL,
	"input" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"messages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"result" text,
	"error" text,
	"tool_calls" integer DEFAULT 0 NOT NULL,
	"model_calls" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(14, 8) DEFAULT 0 NOT NULL,
	"token_hash" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "bot_runs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "bot_runs_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "bot_steps" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"run_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"kind" text NOT NULL,
	"tool" text,
	"effect" text,
	"args" jsonb,
	"status" text NOT NULL,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_steps_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "bots" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"instructions" text NOT NULL,
	"model" text,
	"model_source_id" text,
	"scopes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"approval_effects" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"send_cap_per_day" integer DEFAULT 20 NOT NULL,
	"max_minutes" integer DEFAULT 10 NOT NULL,
	"max_tool_calls" integer DEFAULT 40 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bots_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "bots_id_unique" UNIQUE("id"),
	CONSTRAINT "bots_tenant_id_name_unique" UNIQUE("tenant_id","name")
);
--> statement-breakpoint
CREATE TABLE "room_messages" (
	"seq" bigserial NOT NULL,
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"room_id" text NOT NULL,
	"author_type" text NOT NULL,
	"author_id" text,
	"author_name" text NOT NULL,
	"body" text NOT NULL,
	"run_id" text,
	"approval_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "room_messages_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "rooms" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"member_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bot_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rooms_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "rooms_id_unique" UNIQUE("id"),
	CONSTRAINT "rooms_tenant_id_slug_unique" UNIQUE("tenant_id","slug")
);
--> statement-breakpoint
CREATE TABLE "routines" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"name" text NOT NULL,
	"trigger" text NOT NULL,
	"cron" text,
	"instructions" text NOT NULL,
	"room_id" text,
	"max_minutes" integer DEFAULT 10 NOT NULL,
	"max_tool_calls" integer DEFAULT 40 NOT NULL,
	"night_only" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routines_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "routines_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "scribe_notes" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"created_by" text NOT NULL,
	"title" text NOT NULL,
	"source" text NOT NULL,
	"consent_at" timestamp with time zone NOT NULL,
	"filename" text NOT NULL,
	"mime" text NOT NULL,
	"audio_key" text,
	"size_bytes" integer NOT NULL,
	"duration_s" numeric(10, 2),
	"status" text DEFAULT 'transcribing' NOT NULL,
	"error" text,
	"transcript" text,
	"stt_model" text,
	"note" jsonb,
	"note_model" text,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"audio_delete_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scribe_notes_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "bot_approvals" ADD CONSTRAINT "bot_approvals_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_approvals" ADD CONSTRAINT "bot_approvals_tenant_id_run_id_bot_runs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."bot_runs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_jobs" ADD CONSTRAINT "bot_jobs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_runs" ADD CONSTRAINT "bot_runs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_runs" ADD CONSTRAINT "bot_runs_tenant_id_bot_id_bots_tenant_id_id_fk" FOREIGN KEY ("tenant_id","bot_id") REFERENCES "public"."bots"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_steps" ADD CONSTRAINT "bot_steps_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_steps" ADD CONSTRAINT "bot_steps_tenant_id_run_id_bot_runs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."bot_runs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_tenant_id_room_id_rooms_tenant_id_id_fk" FOREIGN KEY ("tenant_id","room_id") REFERENCES "public"."rooms"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_tenant_id_bot_id_bots_tenant_id_id_fk" FOREIGN KEY ("tenant_id","bot_id") REFERENCES "public"."bots"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scribe_notes" ADD CONSTRAINT "scribe_notes_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_approvals_status_idx" ON "bot_approvals" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "bot_jobs_queue_idx" ON "bot_jobs" USING btree ("status","run_at");--> statement-breakpoint
CREATE INDEX "bot_runs_bot_idx" ON "bot_runs" USING btree ("tenant_id","bot_id","created_at");--> statement-breakpoint
CREATE INDEX "bot_runs_token_idx" ON "bot_runs" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "bot_steps_run_idx" ON "bot_steps" USING btree ("tenant_id","run_id","created_at");--> statement-breakpoint
CREATE INDEX "bot_steps_send_idx" ON "bot_steps" USING btree ("tenant_id","bot_id","effect","created_at");--> statement-breakpoint
CREATE INDEX "room_messages_room_idx" ON "room_messages" USING btree ("tenant_id","room_id","seq");--> statement-breakpoint
CREATE INDEX "routines_due_idx" ON "routines" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "scribe_notes_time_idx" ON "scribe_notes" USING btree ("tenant_id","created_at");