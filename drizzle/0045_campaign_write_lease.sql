-- 新增字段都有安全默认值；旧数据无需修改，旧失败邮件与收费凭据全部保留。
ALTER TABLE campaign_jobs ADD COLUMN write_token text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE campaign_jobs ADD COLUMN write_started_at timestamp with time zone;--> statement-breakpoint
ALTER TABLE campaign_jobs ADD COLUMN write_revision integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE campaign_jobs ADD CONSTRAINT campaign_write_revision_nonnegative CHECK (write_revision >= 0);--> statement-breakpoint
ALTER TABLE campaign_jobs ADD CONSTRAINT campaign_write_lease_pair CHECK ((write_token = '' AND write_started_at IS NULL) OR (write_token <> '' AND write_started_at IS NOT NULL));
