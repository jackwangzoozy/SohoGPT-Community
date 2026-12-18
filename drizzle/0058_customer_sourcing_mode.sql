CREATE TABLE IF NOT EXISTS "batch_memberships" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "company_id" text NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
  "batch_id" text NOT NULL,
  "mode" text NOT NULL,
  "stage" text NOT NULL DEFAULT 'new',
  "cutpoint" text NOT NULL DEFAULT '',
  "platform_id" text NOT NULL DEFAULT '',
  "source_row" text NOT NULL DEFAULT '',
  "source_sheet" text NOT NULL DEFAULT '',
  "source_file" text NOT NULL DEFAULT '',
  "relevance" text NOT NULL DEFAULT '',
  "email_candidates" text NOT NULL DEFAULT '[]',
  "risk_flags" text NOT NULL DEFAULT '[]',
  "source_meta" text NOT NULL DEFAULT '{}',
  "evidence" text NOT NULL DEFAULT '',
  "email_id" text NOT NULL DEFAULT '',
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "batch_memberships_mode_ck" CHECK ("mode" IN ('tavily_only')),
  CONSTRAINT "batch_memberships_stage_ck" CHECK ("stage" IN ('new','researching','researched','drafting','drafted','insufficient','held')),
  CONSTRAINT "batch_memberships_batch_ck" CHECK (length("batch_id") > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "batch_memberships_key" ON "batch_memberships" ("company_id","batch_id","customer_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "batch_memberships_pick" ON "batch_memberships" ("user_id","company_id","batch_id","stage");
--> statement-breakpoint
ALTER TABLE "batch_memberships" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "batch_memberships" TO sohobot_app USING (user_id = current_setting('app.user_id', true)) WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "batch_memberships" TO sohobot_app;
