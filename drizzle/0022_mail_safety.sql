-- Existing mailboxes have no historical binding timestamp. Only new bindings start warmup.
ALTER TABLE smtp_accounts ADD COLUMN bound_at timestamptz;
--> statement-breakpoint
ALTER TABLE smtp_accounts ALTER COLUMN bound_at SET DEFAULT now();
--> statement-breakpoint
ALTER TABLE customers ADD COLUMN email_issue text NOT NULL DEFAULT '', ADD COLUMN issue_address text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE emails ADD COLUMN bounced_at timestamptz, ADD COLUMN recipient_risk_approved boolean NOT NULL DEFAULT false, ADD COLUMN recipient_checked_address text NOT NULL DEFAULT '', ADD COLUMN recipient_risk text NOT NULL DEFAULT ''
  CHECK (recipient_risk IN ('', 'catch_all', 'unknown'));
