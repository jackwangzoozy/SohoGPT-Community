ALTER TABLE "imap_accounts" ADD COLUMN "last_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "imap_accounts" ADD COLUMN "last_uid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "timezone" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "contact_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "reply_intent" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "last_contact_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "managed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "campaign_units" ADD COLUMN "boost" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaign_jobs" ADD COLUMN "qualified" boolean;--> statement-breakpoint
ALTER TABLE "campaign_jobs" ADD COLUMN "score" integer;--> statement-breakpoint
ALTER TABLE "campaign_jobs" ADD COLUMN "reason" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "reply_intent" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "reply_intent_detail" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "follow_up_n" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "parent_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE TABLE "campaign_rounds" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"leads" integer DEFAULT 0 NOT NULL,
	"researched" integer DEFAULT 0 NOT NULL,
	"drafted" integer DEFAULT 0 NOT NULL,
	"queued" integer DEFAULT 0 NOT NULL,
	"credits" integer DEFAULT 0 NOT NULL,
	"outcome" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL
);--> statement-breakpoint
CREATE INDEX "idx_campaign_rounds" ON "campaign_rounds" USING btree ("user_id","campaign_id","started_at");--> statement-breakpoint
ALTER TABLE "campaign_rounds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "campaign_rounds_tenant_isolation" ON "campaign_rounds" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "campaign_rounds" TO sohobot_app;
