-- 0033：robots.txt 规则也落库（跨进程/重启共享）
--
-- 背景：robots.ts 原来只有进程内 Map 缓存（1 小时）。多实例部署或者一次发布重启，
-- 缓存就全空了，每个站都要重新拉一遍 robots.txt；托管一轮几十个站，白白多几十个请求。
-- 规则本身跟租户无关，但**哪个租户在抓哪个域**是隐私，所以仍然落在租户表里，各存一份。
--
-- 复用 crawl_cache：加 kind 区分两类缓存，唯一索引从 (user_id, domain) 改成 (user_id, kind, domain)。
-- 不改表名是为了不动已经建好的 GRANT / RLS 策略（新表要额外授一次权，见 docs/TENANCY.md）。
ALTER TABLE "crawl_cache" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'crawl' NOT NULL;--> statement-breakpoint
-- kind='robots' 时存 robots.txt 原文：解析在读取时做，以后改解析器不用把缓存作废
ALTER TABLE "crawl_cache" ADD COLUMN IF NOT EXISTS "body" text DEFAULT '' NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS "idx_crawl_cache_domain";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_crawl_cache_kind_domain" ON "crawl_cache" USING btree ("user_id","kind","domain");
