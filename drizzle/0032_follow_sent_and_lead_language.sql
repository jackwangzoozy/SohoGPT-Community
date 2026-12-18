-- 0032：跟进信「已发」状态 + 线索级语言覆盖
-- 跟进信以前只有内容没有状态：用户复制发出去以后没法标记，容易重复发同一封。
-- 记两个时间戳就够（谁发的、什么时候发的不重要，重要的是别发第二遍）。
ALTER TABLE "emails" ADD COLUMN IF NOT EXISTS "follow1_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN IF NOT EXISTS "follow2_sent_at" timestamp with time zone;--> statement-breakpoint

-- 空 = 按客户国家推断（lib/mail-language.ts 的 languageForCountry）；非空 = 用户为这条线索指定的语言。
-- 真实场景：客户在马德里但一直用英文谈业务，按国家推断会写西语，需要能覆盖。
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "language" text DEFAULT '' NOT NULL;
