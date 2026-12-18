-- 不回填猜测的历史分数，不更改旧评分、人工改判、任务快照。
-- 两张旧表已有全局唯一主键 id，因此 (user_id,id) 必然唯一；不修改旧行。
CREATE UNIQUE INDEX uq_assessment_customer_owner ON customers(user_id, id);--> statement-breakpoint
CREATE UNIQUE INDEX uq_assessment_company_owner ON companies(user_id, id);--> statement-breakpoint
CREATE TABLE lead_assessments (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 customer_id text NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 company_id text NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
 campaign_id text NOT NULL DEFAULT '', product text NOT NULL, buyer_types text NOT NULL,
 threshold integer NOT NULL, score integer NOT NULL, qualified boolean NOT NULL,
 reason text NOT NULL, manual boolean NOT NULL DEFAULT false, source text NOT NULL,
 rule_version text NOT NULL, evidence_version text NOT NULL, evidence text NOT NULL, research_snapshot text NOT NULL, created_at timestamptz NOT NULL,
 CONSTRAINT assessment_customer_owner FOREIGN KEY (user_id, customer_id) REFERENCES customers(user_id,id) ON DELETE CASCADE,
 CONSTRAINT assessment_company_owner FOREIGN KEY (user_id, company_id) REFERENCES companies(user_id,id) ON DELETE RESTRICT,
 CONSTRAINT assessment_score_range CHECK (score BETWEEN 0 AND 100 AND threshold BETWEEN 0 AND 100),
 CONSTRAINT assessment_context_required CHECK (length(trim(product)) > 0 AND jsonb_array_length(buyer_types::jsonb) > 0)
);--> statement-breakpoint
CREATE INDEX idx_assessment_context ON lead_assessments(user_id, customer_id, company_id, created_at);--> statement-breakpoint
ALTER TABLE lead_assessments ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON lead_assessments TO sohobot_app USING (user_id = current_setting('app.user_id', true)) WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_assessments TO sohobot_app;--> statement-breakpoint
ALTER TABLE campaign_jobs ADD COLUMN assessment_id text REFERENCES lead_assessments(id) ON DELETE SET NULL;
