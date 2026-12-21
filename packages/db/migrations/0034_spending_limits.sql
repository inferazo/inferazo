CREATE TABLE "spend_alerts" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"limit_id" text NOT NULL,
	"period_start" text NOT NULL,
	"level" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"period" text NOT NULL,
	"limit_usd" numeric(14, 8) NOT NULL,
	"spent_usd" numeric(14, 8) NOT NULL,
	"email" boolean DEFAULT false NOT NULL,
	"emailed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_alerts_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "spend_alerts_once" UNIQUE("tenant_id","limit_id","period_start","level")
);
--> statement-breakpoint
CREATE TABLE "spend_counters" (
	"tenant_id" text NOT NULL,
	"limit_id" text NOT NULL,
	"period_start" text NOT NULL,
	"spent_usd" numeric(14, 8) DEFAULT 0 NOT NULL,
	"reserved_usd" numeric(14, 8) DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_counters_tenant_id_limit_id_period_start_pk" PRIMARY KEY("tenant_id","limit_id","period_start")
);
--> statement-breakpoint
CREATE TABLE "spend_limits" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text DEFAULT '' NOT NULL,
	"period" text NOT NULL,
	"limit_usd" numeric(14, 8) NOT NULL,
	"email_warning" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_limits_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "spend_limits_unique" UNIQUE("tenant_id","scope","scope_id","period")
);
--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "bot_id" text;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "bot_runs" ADD COLUMN "stop_reason" text;--> statement-breakpoint
ALTER TABLE "spend_alerts" ADD CONSTRAINT "spend_alerts_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_alerts" ADD CONSTRAINT "spend_alerts_tenant_id_limit_id_spend_limits_tenant_id_id_fk" FOREIGN KEY ("tenant_id","limit_id") REFERENCES "public"."spend_limits"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_counters" ADD CONSTRAINT "spend_counters_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_counters" ADD CONSTRAINT "spend_counters_tenant_id_limit_id_spend_limits_tenant_id_id_fk" FOREIGN KEY ("tenant_id","limit_id") REFERENCES "public"."spend_limits"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_limits" ADD CONSTRAINT "spend_limits_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "model_usage_time_idx" ON "model_usage" USING btree ("tenant_id","created_at");