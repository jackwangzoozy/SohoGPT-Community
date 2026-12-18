ALTER TABLE api_provider_accounts ADD COLUMN quota_group text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE api_provider_accounts ADD COLUMN unit_cost_usd double precision;
--> statement-breakpoint
ALTER TABLE api_provider_accounts ADD COLUMN allowed_operations text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE api_provider_accounts ADD CONSTRAINT api_account_cost_nonnegative CHECK (unit_cost_usd IS NULL OR (unit_cost_usd >= 0 AND unit_cost_usd < 'Infinity'::float8));
--> statement-breakpoint
ALTER TABLE api_provider_accounts ADD CONSTRAINT api_account_operations_array CHECK (jsonb_typeof(allowed_operations::jsonb) = 'array');
--> statement-breakpoint
CREATE TABLE api_account_leases (
 id text PRIMARY KEY,
 provider_id text NOT NULL REFERENCES api_providers(id) ON DELETE RESTRICT,
 account_id text NOT NULL REFERENCES api_provider_accounts(id) ON DELETE CASCADE,
 group_key text NOT NULL,
 operation text NOT NULL CHECK (length(trim(operation)) > 0),
 resource_id text NOT NULL DEFAULT '',
 state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled','released','unknown')),
 expires_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX idx_api_leases_group ON api_account_leases(provider_id,group_key,state);
--> statement-breakpoint
CREATE INDEX idx_api_leases_resource ON api_account_leases(provider_id,resource_id);
--> statement-breakpoint
CREATE TABLE api_account_blocks (
 id text PRIMARY KEY,
 account_id text NOT NULL REFERENCES api_provider_accounts(id) ON DELETE CASCADE,
 operation text NOT NULL,
 reason text NOT NULL,
 until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(account_id,operation)
);
--> statement-breakpoint
REVOKE ALL ON api_account_leases, api_account_blocks FROM sohobot_app;
