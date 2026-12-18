ALTER TABLE "customers" ADD COLUMN "fit_reason" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "qualified" boolean;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "score_threshold" integer DEFAULT 80 NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN "score_threshold" integer DEFAULT 80 NOT NULL;
