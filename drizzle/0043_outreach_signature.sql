ALTER TABLE emails ADD COLUMN IF NOT EXISTS manual_approved_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE emails ADD COLUMN IF NOT EXISTS signature_text text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE emails ADD COLUMN IF NOT EXISTS signature_image_id text NOT NULL DEFAULT '';
