-- 新列默认空对象：旧品牌没有被擅自启用任何商业禁令，不修改旧档案或邮件。
ALTER TABLE companies ADD COLUMN commercial_policy jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_commercial_policy_object
CHECK (jsonb_typeof(commercial_policy) = 'object');
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_commercial_policy_values CHECK (
  coalesce(commercial_policy->>'freeSamples', 'unspecified') IN ('unspecified', 'forbid') AND
  coalesce(commercial_policy->>'freeShipping', 'unspecified') IN ('unspecified', 'forbid') AND
  coalesce(commercial_policy->>'sampleCredit', 'unspecified') IN ('unspecified', 'forbid') AND
  coalesce(commercial_policy->>'discounts', 'unspecified') IN ('unspecified', 'forbid') AND
  coalesce(commercial_policy->>'exclusivity', 'unspecified') IN ('unspecified', 'forbid') AND
  coalesce(commercial_policy->>'sellerRole', 'unspecified') IN ('unspecified', 'platform', 'trading_company', 'manufacturer')
);
