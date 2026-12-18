ALTER TABLE "companies" ADD COLUMN "founded_year" integer;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "main_categories" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "sender_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "sender_title" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "sender_email" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_founded_year_range" CHECK ("founded_year" IS NULL OR ("founded_year" >= 1800 AND "founded_year" <= 2100));--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "style_version" text DEFAULT 'v1' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD CONSTRAINT "emails_style_version_known" CHECK ("style_version" IN ('v1', 'v2'));
