-- 0040：收信（IMAP）邮箱也能绑定公司
--
-- 发信邮箱早就有 company_ids，收信邮箱没有。收到回信时只能靠「哪封信被回复过」猜公司，
-- 猜不到就落到「只有一家公司」的兜底。这里补上绑定关系，页面与发信邮箱一样可多选。
ALTER TABLE "imap_accounts" ADD COLUMN IF NOT EXISTS "company_ids" text DEFAULT '[]' NOT NULL;
