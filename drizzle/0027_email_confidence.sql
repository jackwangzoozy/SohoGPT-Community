-- 邮箱可信度：只有 verified 允许直接自动发信；public_found（Tavily 网页搜到的）必须人工确认
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "email_confidence" text DEFAULT '' NOT NULL;
