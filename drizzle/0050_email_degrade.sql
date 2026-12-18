ALTER TABLE campaigns ADD COLUMN email_degrade_reason text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE campaigns ADD COLUMN email_degraded_at timestamptz;
--> statement-breakpoint
ALTER TABLE customers ADD COLUMN email_provider text NOT NULL DEFAULT '';
