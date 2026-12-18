ALTER TABLE "smtp_accounts" ALTER COLUMN "secret_env" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "smtp_accounts" ADD COLUMN "secret_enc" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "imap_accounts" ALTER COLUMN "secret_env" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "imap_accounts" ADD COLUMN "secret_enc" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"purpose" text DEFAULT 'register' NOT NULL,
	"code_hash" text NOT NULL,
	"ip" text DEFAULT '' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_email_codes_email" ON "email_codes" USING btree ("email","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_email_codes_ip" ON "email_codes" USING btree ("ip","created_at");
