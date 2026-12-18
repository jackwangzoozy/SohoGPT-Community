-- 原约束已保证旧数据只含 v1/v2/v3；保留所有历史版本，只增加本次标准 v4。
ALTER TABLE emails DROP CONSTRAINT emails_style_version_known;--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT emails_style_version_known CHECK (style_version IN ('v1', 'v2', 'v3', 'v4'));
