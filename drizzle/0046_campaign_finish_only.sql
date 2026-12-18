-- 新列有默认值；已达标任务只标记收尾，不改线索、邮件和积分。
ALTER TABLE campaigns ADD COLUMN finish_only boolean NOT NULL DEFAULT false;--> statement-breakpoint
UPDATE campaigns SET finish_only = true WHERE pause_reason = 'done:goal'
 OR (budget_mode = 'qualified_leads' AND goal_qualified_leads > 0 AND qualified_count >= goal_qualified_leads);
