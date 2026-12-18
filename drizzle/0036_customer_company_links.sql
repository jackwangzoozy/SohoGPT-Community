-- 0036：客户与我方公司的独立关联。
CREATE TABLE IF NOT EXISTS "customer_company_links" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "company_id" text NOT NULL REFERENCES "companies"("id") ON DELETE RESTRICT,
  "customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "uq_customer_company_link" ON "customer_company_links" ("user_id", "company_id", "customer_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_customer_company_links_company" ON "customer_company_links" ("user_id", "company_id");--> statement-breakpoint

-- 先用明确的品牌归属回填；没有 owner 的单品牌账号可安全归入唯一公司。
INSERT INTO "customer_company_links" ("id", "user_id", "company_id", "customer_id", "created_at")
SELECT md5(c.user_id || ':' || c.owner_company_id || ':' || c.id), c.user_id, c.owner_company_id, c.id, now()
FROM "customers" c
JOIN "companies" company ON company.id = c.owner_company_id AND company.user_id = c.user_id
WHERE c.owner_company_id <> ''
ON CONFLICT DO NOTHING;--> statement-breakpoint

INSERT INTO "customer_company_links" ("id", "user_id", "company_id", "customer_id", "created_at")
SELECT md5(c.user_id || ':' || one_company.id || ':' || c.id), c.user_id, one_company.id, c.id, now()
FROM "customers" c
JOIN (
  SELECT user_id, min(id) AS id FROM "companies" GROUP BY user_id HAVING count(*) = 1
) one_company ON one_company.user_id = c.user_id
WHERE c.owner_company_id = ''
ON CONFLICT DO NOTHING;--> statement-breakpoint

ALTER TABLE "customer_company_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS "tenant_isolation_customer_company_links" ON "customer_company_links";--> statement-breakpoint
CREATE POLICY "tenant_isolation_customer_company_links" ON "customer_company_links" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customer_company_links" TO sohobot_app;
