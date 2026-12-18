-- 0029：开发信语言与跟进信 + 官网抓取缓存
ALTER TABLE "emails" ADD COLUMN IF NOT EXISTS "language" text DEFAULT 'en' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN IF NOT EXISTS "follow1" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN IF NOT EXISTS "follow2" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN IF NOT EXISTS "follow_plan" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crawl_cache" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"domain" text NOT NULL,
	"items" text DEFAULT '[]' NOT NULL,
	"page_count" integer DEFAULT 0 NOT NULL,
	"chars" integer DEFAULT 0 NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_crawl_cache_domain" ON "crawl_cache" USING btree ("user_id","domain");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_crawl_cache_expiry" ON "crawl_cache" USING btree ("expires_at");--> statement-breakpoint
-- 新表必须单独授权：tenant() 的每个查询都在 sohobot_app 角色下执行（见 0001_rls.sql），
-- 少了这句会在租户事务里直接 permission denied（表现为「缓存读不出来」，很难查）
GRANT SELECT, INSERT, UPDATE, DELETE ON "crawl_cache" TO sohobot_app;--> statement-breakpoint
ALTER TABLE "crawl_cache" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "crawl_cache_tenant_isolation" ON "crawl_cache" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
