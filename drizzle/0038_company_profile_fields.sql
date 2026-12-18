-- 0038：公司档案补齐 sohogpt 的字段（公司管理页按 sohogpt 的顺序与分组排）
--
-- 只有这 11 列是新的。其余列（tone / whatsapp / founded_year / main_categories /
-- sender_name / sender_title / sender_email / buyer_suggestions / onboarding_*）
-- 已经在 0037 及更早的迁移里建好了。
--
-- 用 IF NOT EXISTS 兜底：PGlite 与外部 Postgres 共用这份 SQL，
-- 万一某个环境是手工加过列的，也不会把启动迁移整个打断。
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "industry" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "markets" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "certifications" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "profile_source" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "buyer_personas" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "applications" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "differentiators" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "brand_positioning" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "delivery_capabilities" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "content_exclusions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "profile_evidence" text DEFAULT '[]' NOT NULL;
