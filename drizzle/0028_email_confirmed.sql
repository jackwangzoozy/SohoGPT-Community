-- 0028：邮箱人工确认（Hunter 额度用完 → Tavily 兜底拿到 public_found 时，由用户确认一次即可继续）
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "email_confirmed_at" timestamp with time zone;
