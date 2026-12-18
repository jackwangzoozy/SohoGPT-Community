ALTER TABLE "emails" ADD COLUMN "campaign_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "scheduled_task_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "reply_processed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_emails_campaign" ON "emails" ("user_id", "campaign_id", "status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_emails_message_unique" ON "emails" ("user_id", "message_id") WHERE "message_id" <> '';
