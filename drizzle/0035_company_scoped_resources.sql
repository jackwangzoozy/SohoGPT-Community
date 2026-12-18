-- 0035：资源库增加公司归属；可靠的单品牌旧数据自动归入该公司。
-- 多品牌旧资源没有足够证据判断归属，保留为空，待用户后续重新上传或人工归类。
ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "company_id" text DEFAULT '' NOT NULL;--> statement-breakpoint

UPDATE "files" f
SET "company_id" = one_company.id
FROM (
  SELECT user_id, min(id) AS id
  FROM "companies"
  GROUP BY user_id
  HAVING count(*) = 1
) one_company
WHERE f.user_id = one_company.user_id AND f.company_id = '';--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "idx_files_user_company" ON "files" ("user_id", "company_id");
