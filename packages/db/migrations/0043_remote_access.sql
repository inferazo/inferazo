CREATE TABLE "remote_devices" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"user_id" text,
	"status" text DEFAULT 'invited' NOT NULL,
	"invite_hash" text,
	"invite_expires_at" timestamp with time zone,
	"token_hash" text,
	"user_agent" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"joined_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"last_ip" text,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "remote_devices_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "remote_sessions" (
	"session_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"device_id" text,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "remote_sessions_tenant_id_session_id_pk" PRIMARY KEY("tenant_id","session_id")
);
--> statement-breakpoint
ALTER TABLE "remote_devices" ADD CONSTRAINT "remote_devices_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remote_sessions" ADD CONSTRAINT "remote_sessions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "remote_devices_token_idx" ON "remote_devices" USING btree ("tenant_id","token_hash");--> statement-breakpoint
CREATE INDEX "remote_devices_invite_idx" ON "remote_devices" USING btree ("tenant_id","invite_hash");--> statement-breakpoint
CREATE INDEX "remote_sessions_user_idx" ON "remote_sessions" USING btree ("tenant_id","user_id");