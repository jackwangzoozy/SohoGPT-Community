-- 0112 三个标题轮换：记录实际发出的是第几个，按它比较回复率。
-- 老信默认 0，等于「当时固定发第一个」，不改变任何历史标题或发送记录。
ALTER TABLE emails ADD COLUMN subject_variant integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT emails_subject_variant_range CHECK (subject_variant BETWEEN 0 AND 2);
