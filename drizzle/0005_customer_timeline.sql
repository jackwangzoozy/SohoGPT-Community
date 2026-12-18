CREATE TABLE "customer_events" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"type" text NOT NULL,
	"payload" text DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "alt_emails" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "alt_websites" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_customer_events_customer" ON "customer_events" USING btree ("user_id","customer_id","created_at");--> statement-breakpoint
ALTER TABLE "customer_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "customer_events_tenant_isolation" ON "customer_events" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customer_events" TO sohobot_app;
