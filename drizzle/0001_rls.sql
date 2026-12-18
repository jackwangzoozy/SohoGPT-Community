-- 0001_rls：行级安全兜底（Row-Level Security）
--
-- 原理：应用每个租户事务开头执行
--   select set_config('app.user_id', '<当前用户>', true), set_config('role', 'sohobot_app', true)
-- 之后该事务里的 SQL 以 sohobot_app 角色执行，只能看到/写入 user_id = app.user_id 的行。
-- 即使应用层漏写了 where user_id，数据库也只会返回 0 行；写入别人的 user_id 会被 WITH CHECK 拒绝。
--
-- 系统级访问（登录查邮箱、支付回调、兑换码、worker 扫描）不切换角色，以连接账号（表 owner / 超级用户）执行，不受 RLS 约束。
-- current_setting(..., true)：未设置时返回 NULL，NULL 与任何 user_id 比较都不成立 → 默认拒绝。

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sohobot_app') THEN
    CREATE ROLE sohobot_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
--> statement-breakpoint
-- 让执行迁移/应用连接的账号可以 SET ROLE sohobot_app（超级用户本身就可以，此句对其无副作用）
GRANT sohobot_app TO CURRENT_USER;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "companies" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "companies_tenant_isolation" ON "companies" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "companies" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "smtp_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "smtp_accounts_tenant_isolation" ON "smtp_accounts" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "smtp_accounts" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "imap_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "imap_accounts_tenant_isolation" ON "imap_accounts" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "imap_accounts" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "conversations_tenant_isolation" ON "conversations" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "conversations" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "messages_tenant_isolation" ON "messages" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "messages" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "files_tenant_isolation" ON "files" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "files" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "customers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "customers_tenant_isolation" ON "customers" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customers" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "campaigns" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "campaigns_tenant_isolation" ON "campaigns" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "campaigns" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "campaign_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "campaign_events_tenant_isolation" ON "campaign_events" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "campaign_events" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "scheduled_tasks_tenant_isolation" ON "scheduled_tasks" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "scheduled_tasks" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "emails" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "emails_tenant_isolation" ON "emails" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "emails" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "collectors" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "collectors_tenant_isolation" ON "collectors" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "collectors" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "runs_tenant_isolation" ON "runs" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "runs" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "suppressed" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "suppressed_tenant_isolation" ON "suppressed" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "suppressed" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "orders_tenant_isolation" ON "orders" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "orders" TO sohobot_app;
--> statement-breakpoint
ALTER TABLE "transactions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "transactions_tenant_isolation" ON "transactions" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "transactions" TO sohobot_app;
--> statement-breakpoint
-- users：只能读写自己这一行（注册由系统级完成，租户角色无 INSERT/DELETE 权限）
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "users_self" ON "users" FOR ALL TO sohobot_app
  USING (id = current_setting('app.user_id', true))
  WITH CHECK (id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, UPDATE ON "users" TO sohobot_app;
--> statement-breakpoint
-- 套餐是全局只读配置
GRANT SELECT ON "credit_packages" TO sohobot_app;
--> statement-breakpoint
-- redeem_codes / worker_leases / __drizzle_migrations：不授予租户角色任何权限（仅系统级访问）
REVOKE ALL ON "redeem_codes" FROM sohobot_app;
--> statement-breakpoint
REVOKE ALL ON "worker_leases" FROM sohobot_app;
