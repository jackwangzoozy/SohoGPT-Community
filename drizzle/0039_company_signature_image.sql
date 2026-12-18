-- 0039：公司档案的签名图片（对齐 sohogpt 的 signatureImageId）
--
-- 只存 files 表的文件 id，图片字节留在 data/files；空串表示只有文字签名。
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "signature_image_id" text DEFAULT '' NOT NULL;
