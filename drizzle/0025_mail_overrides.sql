ALTER TABLE smtp_accounts ADD COLUMN skip_warmup boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE smtp_accounts ADD COLUMN override_daily_limit integer NOT NULL DEFAULT 10 CHECK (override_daily_limit BETWEEN 1 AND 500);
--> statement-breakpoint
ALTER TABLE smtp_accounts ADD COLUMN next_delivery_at timestamptz;
--> statement-breakpoint
CREATE TABLE rewrite_batches (
 company_id text NOT NULL REFERENCES companies(id),
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id), campaign_id text NOT NULL REFERENCES campaigns(id),
 customer_ids text NOT NULL, requested integer NOT NULL CHECK(requested BETWEEN 1 AND 200),
 processed integer NOT NULL DEFAULT 0 CHECK(processed >= 0), created integer NOT NULL DEFAULT 0 CHECK(created >= 0),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed')),
 error text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL
);
--> statement-breakpoint
ALTER TABLE rewrite_batches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY rewrite_batches_owner ON rewrite_batches TO sohobot_app USING (user_id=current_setting('app.user_id',true)) WITH CHECK (user_id=current_setting('app.user_id',true));
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE,DELETE ON rewrite_batches TO sohobot_app;
