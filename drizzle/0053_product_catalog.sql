-- 新增空产品库，不从历史自由文本推断 SKU 条件，不覆盖已保存档案。
ALTER TABLE companies ADD COLUMN product_catalog jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_product_catalog_array
CHECK (jsonb_typeof(product_catalog) = 'array' AND jsonb_array_length(product_catalog) <= 500);
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_product_catalog_required CHECK (
 NOT jsonb_path_exists(product_catalog, '$[*] ? (!exists(@.sku) || @.sku == "" || !exists(@.name) || @.name == "" || !exists(@.productLine) || @.productLine == "" || !exists(@.sourceDocument) || @.sourceDocument == "" || !exists(@.sourcePage) || @.sourcePage < 1 || !exists(@.sourceQuote) || @.sourceQuote == "" || !exists(@.status) || (@.status != "verified" && @.status != "needs_review"))')
);
