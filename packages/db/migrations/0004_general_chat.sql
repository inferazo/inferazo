ALTER TABLE "chats" ADD COLUMN "mode" text DEFAULT 'documents' NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "answer_kind" text;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "allow_general_chat" boolean DEFAULT true NOT NULL;