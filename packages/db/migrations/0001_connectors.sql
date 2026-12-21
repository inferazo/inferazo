CREATE TABLE "connectors" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"handle" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets_enc" text,
	"status" text DEFAULT 'pending_auth' NOT NULL,
	"last_error" text,
	"used_by" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connectors_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "connectors_handle_unique" UNIQUE("tenant_id","handle")
);
--> statement-breakpoint
CREATE TABLE "gateway_approvals" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"connector_id" text NOT NULL,
	"principal" text NOT NULL,
	"tool" text NOT NULL,
	"args" jsonb NOT NULL,
	"args_summary" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"result_summary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_approvals_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "gateway_calls" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"connector_id" text NOT NULL,
	"principal" text NOT NULL,
	"tool" text NOT NULL,
	"cap_key" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_calls_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "gateway_principals" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_hint" text NOT NULL,
	"created_by" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_principals_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "gateway_principals_token_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "gateway_scopes" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"connector_id" text NOT NULL,
	"principal" text NOT NULL,
	"access" text DEFAULT 'read' NOT NULL,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"approval_tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"caps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_scopes_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "gateway_scopes_unique" UNIQUE("tenant_id","connector_id","principal")
);
--> statement-breakpoint
CREATE TABLE "oauth_apps" (
	"tenant_id" text NOT NULL,
	"provider" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_enc" text NOT NULL,
	"directory_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_apps_tenant_id_provider_pk" PRIMARY KEY("tenant_id","provider")
);
--> statement-breakpoint
CREATE TABLE "oauth_states" (
	"state" text NOT NULL,
	"tenant_id" text NOT NULL,
	"connector_id" text NOT NULL,
	"provider" text NOT NULL,
	"verifier" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_states_tenant_id_state_pk" PRIMARY KEY("tenant_id","state")
);
--> statement-breakpoint
ALTER TABLE "connectors" ADD CONSTRAINT "connectors_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_approvals" ADD CONSTRAINT "gateway_approvals_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_approvals" ADD CONSTRAINT "gateway_approvals_tenant_id_connector_id_connectors_tenant_id_id_fk" FOREIGN KEY ("tenant_id","connector_id") REFERENCES "public"."connectors"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_calls" ADD CONSTRAINT "gateway_calls_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_principals" ADD CONSTRAINT "gateway_principals_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_scopes" ADD CONSTRAINT "gateway_scopes_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_scopes" ADD CONSTRAINT "gateway_scopes_tenant_id_connector_id_connectors_tenant_id_id_fk" FOREIGN KEY ("tenant_id","connector_id") REFERENCES "public"."connectors"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_apps" ADD CONSTRAINT "oauth_apps_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_states" ADD CONSTRAINT "oauth_states_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gateway_approvals_status_idx" ON "gateway_approvals" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "gateway_calls_cap_idx" ON "gateway_calls" USING btree ("tenant_id","connector_id","principal","cap_key","created_at");