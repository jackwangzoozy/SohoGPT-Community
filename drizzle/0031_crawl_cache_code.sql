-- 0031：官网抓取缓存也记失败结果
-- 只缓存「确定的事实」（站没了、不是网页），不缓存瞬时故障（超时/连不上），否则站恢复了还被挡着。
-- 老数据都是成功缓存，code 为空正合适。
ALTER TABLE "crawl_cache" ADD COLUMN IF NOT EXISTS "code" text DEFAULT '' NOT NULL;
