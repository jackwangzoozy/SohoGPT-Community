-- 批量起草服务端队列（0119）。
--
-- 背景：原来的批量起草是「浏览器 for 循环，一家一家调接口」。后端单家要跑
-- 官网抓取 + Apify 补查，前端每家最多等 8 轮 × 2 秒 = 16 秒就放弃，于是任务停在
-- 「处理中」，必须人工反复点「继续处理」；关掉页面任务就停在那里。
-- 实测 20 多家客户的推进间隔都是 57 分钟——不是平台慢（Apify 单轮实测 57 秒），
-- 而是中间根本没人推进。
--
-- 现在改成：浏览器只负责建任务和看进度，推进交给进程内 worker（lib/engine.ts 的 tick）。
CREATE TABLE IF NOT EXISTS batch_draft_jobs (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL,
  company_id text NOT NULL,
  -- auto | website_apify | directory
  research_mode text NOT NULL DEFAULT 'auto',
  -- running | stopped | done
  status text NOT NULL DEFAULT 'running',
  -- 这个批次最多允许花多少美元在平台补查上；超出后剩余客户自动降级为名录模式
  budget_cap_usd double precision NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_batch_jobs_user ON batch_draft_jobs (user_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS batch_draft_items (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL,
  job_id text NOT NULL,
  customer_id text NOT NULL,
  -- pending | drafted | skipped | failed
  status text NOT NULL DEFAULT 'pending',
  reason text NOT NULL DEFAULT '',
  mail_id text NOT NULL DEFAULT '',
  research_outcome text NOT NULL DEFAULT '',
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- 同一个任务里同一个客户只排一次：重复点击「开始」不会重复花钱
CREATE UNIQUE INDEX IF NOT EXISTS uq_batch_items_job_customer ON batch_draft_items (job_id, customer_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_batch_items_pending ON batch_draft_items (job_id, status);
--> statement-breakpoint
-- 租户三件套：漏了 GRANT 会 permission denied，漏了策略 RLS 会静默返回 0 行。
-- 运行时的 reconcileTenantAccess 能兜底补齐，但那只是防线，不该当默认靠山。
ALTER TABLE batch_draft_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON batch_draft_jobs TO sohobot_app USING (user_id = current_setting('app.user_id', true)) WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON batch_draft_jobs TO sohobot_app;
--> statement-breakpoint
ALTER TABLE batch_draft_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON batch_draft_items TO sohobot_app USING (user_id = current_setting('app.user_id', true)) WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON batch_draft_items TO sohobot_app;
