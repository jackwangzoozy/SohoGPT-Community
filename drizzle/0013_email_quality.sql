ALTER TABLE "emails" ADD COLUMN "quality_score" integer;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "quality_report" text DEFAULT '' NOT NULL;
