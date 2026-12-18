-- 0044：托管任务可以只推公司的一条产品线（品类）。
--
-- 空串 = 沿用公司档案里的全部产品线。老任务迁移后都是空串，行为不变。
-- 这条列只影响这一个任务的城市计划、搜索词、关键词下推、背调评分和写信，
-- 不改公司档案；也不参与「国家 × 客户类型」的单元乘法（上限仍是 48 个）。
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS product text NOT NULL DEFAULT '';
