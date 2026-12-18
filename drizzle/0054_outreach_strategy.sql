ALTER TABLE emails ADD COLUMN sales_strategy jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT emails_sales_strategy_object CHECK (jsonb_typeof(sales_strategy) = 'object');
--> statement-breakpoint
-- 仅扩展允许的版本，不改变历史邮件版本或内容。
ALTER TABLE emails DROP CONSTRAINT emails_style_version_known;
--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT emails_style_version_known CHECK (style_version IN ('v1', 'v2', 'v3', 'v4', 'v5'));
