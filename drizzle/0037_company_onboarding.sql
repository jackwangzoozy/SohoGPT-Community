-- 0037：对话式「配置公司档案」的进度存在公司上（对齐 sohogpt 的 onboarding_sessions）。
-- 按公司一条：step 是 ask / review / done，data 是草案 JSON。
-- 空串 = 还没进过这个流程，所以旧数据不需要回填。
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "onboarding_step" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "onboarding_data" text DEFAULT '' NOT NULL;
