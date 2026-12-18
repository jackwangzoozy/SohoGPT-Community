-- 人工“批量背调”任务（0059）
CREATE TABLE IF NOT EXISTS batch_research_jobs (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  selection_key text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  total integer NOT NULL DEFAULT 0 CHECK (total >= 0),
  draft_opt_in boolean NOT NULL DEFAULT false,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT batch_research_jobs_status CHECK (status IN ('running','stopping','stopped','done'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS batch_research_jobs_active ON batch_research_jobs (company_id, selection_key, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS batch_research_items (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  job_id text NOT NULL REFERENCES batch_research_jobs(id) ON DELETE CASCADE,
  customer_id text NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  membership_id text REFERENCES batch_memberships(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending',
  reason text NOT NULL DEFAULT '',
  reused boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamp with time zone,
  email_id text REFERENCES emails(id) ON DELETE SET NULL,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT batch_research_items_status CHECK (status IN ('pending','running','waiting','researched','drafting','drafted','succeeded','reused','insufficient','failed','held','skipped','unknown','cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS batch_research_items_key ON batch_research_items (company_id, job_id, customer_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS batch_research_items_job_status ON batch_research_items (job_id, status);
--> statement-breakpoint
ALTER TABLE "batch_research_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "batch_research_jobs" TO sohobot_app USING (user_id = current_setting('app.user_id', true)) WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "batch_research_jobs" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "batch_research_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "batch_research_items" TO sohobot_app USING (user_id = current_setting('app.user_id', true)) WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "batch_research_items" TO sohobot_app;

--> statement-breakpoint
-- 复合唯一键，便于 job/item 的 (user, brand, job) 一致性约束
CREATE UNIQUE INDEX IF NOT EXISTS batch_research_jobs_owner_key ON batch_research_jobs (id, user_id, company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS batch_research_items_owner_key ON batch_research_items (id, user_id, company_id);
--> statement-breakpoint

--> statement-breakpoint
-- items 必须挂在同一 user+brand 的 job 上（复合外键，不是唯一键）
ALTER TABLE batch_research_items
  ADD CONSTRAINT batch_research_items_job_owner_fk
  FOREIGN KEY (job_id, user_id, company_id)
  REFERENCES batch_research_jobs (id, user_id, company_id)
  ON DELETE CASCADE;
