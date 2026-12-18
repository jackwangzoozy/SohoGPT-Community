CREATE TABLE "actor_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"provider_run_id" text DEFAULT '' NOT NULL,
	"actor_id" text NOT NULL,
	"channel" text DEFAULT '' NOT NULL,
	"origin" text DEFAULT 'chat' NOT NULL,
	"conversation_id" text DEFAULT '' NOT NULL,
	"call_id" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'STARTING' NOT NULL,
	"input" text DEFAULT '{}' NOT NULL,
	"params" text DEFAULT '{}' NOT NULL,
	"budget_usd" double precision DEFAULT 0 NOT NULL,
	"estimated_usd" double precision DEFAULT 0 NOT NULL,
	"actual_usd" double precision,
	"dataset_id" text DEFAULT '' NOT NULL,
	"item_count" integer DEFAULT 0 NOT NULL,
	"raw_sample" text DEFAULT '[]' NOT NULL,
	"raw_truncated" boolean DEFAULT false NOT NULL,
	"imported_added" integer DEFAULT 0 NOT NULL,
	"imported_updated" integer DEFAULT 0 NOT NULL,
	"imported" boolean DEFAULT false NOT NULL,
	"error" text DEFAULT '' NOT NULL,
	"fallback_of" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "lead_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"run_id" text DEFAULT '' NOT NULL,
	"actor_id" text DEFAULT '' NOT NULL,
	"channel" text NOT NULL,
	"source_url" text DEFAULT '' NOT NULL,
	"evidence" text DEFAULT '{}' NOT NULL,
	"fields" text DEFAULT '[]' NOT NULL,
	"confidence" text DEFAULT 'low' NOT NULL,
	"tags" text DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_actors" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"channel" text DEFAULT 'custom' NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"input_template" text DEFAULT '{}' NOT NULL,
	"unit_usd" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "channel" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "source_url" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "confidence" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "tags" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "fit_score" integer;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_actor_runs_user" ON "actor_runs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_actor_runs_status" ON "actor_runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_lead_sources_customer" ON "lead_sources" USING btree ("user_id","customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_lead_sources_unique" ON "lead_sources" USING btree ("user_id","customer_id","run_id","source_url");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_user_actors_unique" ON "user_actors" USING btree ("user_id","actor_id");--> statement-breakpoint
ALTER TABLE "actor_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "actor_runs_tenant_isolation" ON "actor_runs" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "actor_runs" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "lead_sources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "lead_sources_tenant_isolation" ON "lead_sources" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "lead_sources" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "user_actors" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "user_actors_tenant_isolation" ON "user_actors" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "user_actors" TO sohobot_app;
