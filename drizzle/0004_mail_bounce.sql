ALTER TABLE "emails" ADD COLUMN "sending_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "from_addr" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_emails_to" ON "emails" USING btree ("user_id","to_addr");