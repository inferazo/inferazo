CREATE TABLE "page_block_uses" (
	"tenant_id" text NOT NULL,
	"id" text NOT NULL,
	"page_id" text NOT NULL,
	"block_id" text NOT NULL,
	"who" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_block_uses_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "imported_from" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "imported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "allow_live_pages" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "allow_assistant_import" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "page_block_uses" ADD CONSTRAINT "page_block_uses_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_block_uses" ADD CONSTRAINT "page_block_uses_tenant_id_page_id_pages_tenant_id_id_fk" FOREIGN KEY ("tenant_id","page_id") REFERENCES "public"."pages"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_block_uses_who_idx" ON "page_block_uses" USING btree ("tenant_id","who","created_at");