ALTER TABLE campaign_units ADD COLUMN last_prospected_at timestamptz;
--> statement-breakpoint
ALTER TABLE campaign_jobs ADD COLUMN website_contact_attempts integer NOT NULL DEFAULT 0 CHECK (website_contact_attempts >= 0),
  ADD COLUMN website_contact_next_at timestamptz;
