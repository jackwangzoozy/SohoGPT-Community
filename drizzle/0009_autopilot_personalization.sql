ALTER TABLE "campaigns" ADD COLUMN "company_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "company_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "product_summary" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "reserve_credits" integer;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "cap_credits" integer;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "goal_qualified_leads" integer;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "daily_cap_credits" integer;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "exclude_domains" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "autonomy" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "event_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "credits_spent" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "qualified_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "failure_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "pause_reason" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaign_events" ADD COLUMN "seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_events_campaign_seq" ON "campaign_events" USING btree ("campaign_id","seq");--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "idempotency_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "origin" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "personalization" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "research_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "subjects" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "degraded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_emails_idempotency" ON "emails" USING btree ("user_id","idempotency_key") WHERE "idempotency_key" <> '';--> statement-breakpoint
CREATE TABLE "lead_researches" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"business" text DEFAULT '' NOT NULL,
	"fit_score" integer,
	"fit_reasons" text DEFAULT '[]' NOT NULL,
	"contacts" text DEFAULT '[]' NOT NULL,
	"evidence" text DEFAULT '[]' NOT NULL,
	"social" text DEFAULT '[]' NOT NULL,
	"gaps" text DEFAULT '[]' NOT NULL,
	"status" text DEFAULT 'partial' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "idx_lead_researches_customer" ON "lead_researches" USING btree ("user_id","customer_id");--> statement-breakpoint
CREATE TABLE "campaign_units" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"country" text NOT NULL,
	"buyer_type" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "idx_campaign_units_key" ON "campaign_units" USING btree ("user_id","campaign_id","country","buyer_type");--> statement-breakpoint
CREATE TABLE "campaign_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"unit_id" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"email_id" text DEFAULT '' NOT NULL,
	"error" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "idx_campaign_jobs_lead" ON "campaign_jobs" USING btree ("user_id","campaign_id","customer_id");--> statement-breakpoint
ALTER TABLE "lead_researches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "lead_researches_tenant_isolation" ON "lead_researches" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "lead_researches" TO sohobot_app;--> statement-breakpoint
ALTER TABLE "campaign_units" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "campaign_units_tenant_isolation" ON "campaign_units" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "campaign_units" TO sohobot_app;--> statement-breakpoint
ALTER TABLE "campaign_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "campaign_jobs_tenant_isolation" ON "campaign_jobs" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "campaign_jobs" TO sohobot_app;
