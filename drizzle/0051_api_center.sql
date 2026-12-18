-- API管理中心 V1.0（V2.0.2 数据底座）
--
-- 说明：
-- 1. 这些是「平台级」配置表（管理员维护），不带 user_id、不走 RLS；
--    租户私有账户用 owner_scope='tenant' + tenant_id 区分，读写一律走后端管理员接口。
-- 2. 额度账本、请求记录、费用归因只追加，不因删除凭据而删除历史。
-- 3. 一个账户最多一个有效密钥（api_credentials.account_id 唯一）。

CREATE TABLE api_providers (
  id text PRIMARY KEY,
  label text NOT NULL,
  kind text NOT NULL DEFAULT 'search',
  unit text NOT NULL DEFAULT 'request',
  unit_price_usd double precision NOT NULL DEFAULT 0,
  price_verified boolean NOT NULL DEFAULT false,
  quota_period text NOT NULL DEFAULT 'month',
  capabilities text NOT NULL DEFAULT '[]',
  scheduling_policy text NOT NULL DEFAULT 'priority',
  enabled boolean NOT NULL DEFAULT true,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_provider_period CHECK (quota_period IN ('day', 'month', 'none'))
);
--> statement-breakpoint
CREATE TABLE api_provider_accounts (
  id text PRIMARY KEY,
  provider_id text NOT NULL REFERENCES api_providers(id) ON DELETE RESTRICT,
  owner_scope text NOT NULL DEFAULT 'platform',
  tenant_id text NOT NULL DEFAULT '',
  name text NOT NULL,
  external_account_id text NOT NULL DEFAULT '',
  account_fingerprint text NOT NULL DEFAULT '',
  priority integer NOT NULL DEFAULT 100,
  status text NOT NULL DEFAULT 'active',
  health text NOT NULL DEFAULT 'healthy',
  plan text NOT NULL DEFAULT '',
  monthly_budget_usd double precision,
  daily_budget_usd double precision,
  quota_total double precision,
  quota_used double precision NOT NULL DEFAULT 0,
  quota_unit text NOT NULL DEFAULT '',
  quota_source text NOT NULL DEFAULT 'manual',
  quota_period_start timestamptz,
  quota_reset_at timestamptz,
  quota_synced_at timestamptz,
  month_key text NOT NULL DEFAULT '',
  month_used_usd double precision NOT NULL DEFAULT 0,
  day_key text NOT NULL DEFAULT '',
  day_used_usd double precision NOT NULL DEFAULT 0,
  max_concurrency integer NOT NULL DEFAULT 0,
  memory_mb integer NOT NULL DEFAULT 0,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_error text NOT NULL DEFAULT '',
  cooldown_until timestamptz,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_account_status CHECK (status IN ('active', 'paused', 'quota_exhausted', 'insufficient_balance', 'auth_failed', 'cooldown', 'unverified')),
  CONSTRAINT api_account_scope CHECK (owner_scope IN ('platform', 'tenant')),
  CONSTRAINT api_account_scope_tenant CHECK (owner_scope = 'platform' OR length(tenant_id) > 0),
  CONSTRAINT api_account_priority CHECK (priority >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_api_account_fingerprint ON api_provider_accounts (provider_id, account_fingerprint) WHERE account_fingerprint <> '';
--> statement-breakpoint
CREATE INDEX idx_api_accounts_provider ON api_provider_accounts (provider_id, status, priority);
--> statement-breakpoint
CREATE INDEX idx_api_accounts_tenant ON api_provider_accounts (tenant_id);
--> statement-breakpoint
CREATE TABLE api_credentials (
  id text PRIMARY KEY,
  account_id text NOT NULL UNIQUE REFERENCES api_provider_accounts(id) ON DELETE CASCADE,
  cipher text NOT NULL,
  hint text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  rotated_at timestamptz
);
--> statement-breakpoint
CREATE TABLE api_quota_snapshots (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES api_provider_accounts(id) ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'unknown',
  quota_total double precision,
  quota_used double precision NOT NULL DEFAULT 0,
  quota_unit text NOT NULL DEFAULT '',
  reset_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_snapshot_source CHECK (source IN ('official', 'ledger', 'manual', 'unknown'))
);
--> statement-breakpoint
CREATE INDEX idx_api_snapshots_account ON api_quota_snapshots (account_id, created_at);
--> statement-breakpoint
CREATE TABLE api_usage_ledger (
  id text PRIMARY KEY,
  account_id text NOT NULL DEFAULT '',
  provider_id text NOT NULL,
  tenant_id text NOT NULL DEFAULT '',
  campaign_id text NOT NULL DEFAULT '',
  step_id text NOT NULL DEFAULT '',
  request_id text NOT NULL DEFAULT '',
  kind text NOT NULL,
  unit text NOT NULL DEFAULT 'credit',
  amount double precision NOT NULL DEFAULT 0,
  usd double precision NOT NULL DEFAULT 0,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_ledger_kind CHECK (kind IN ('reserve', 'consume', 'refund', 'adjust'))
);
--> statement-breakpoint
CREATE INDEX idx_api_ledger_budget ON api_usage_ledger (provider_id, created_at);
--> statement-breakpoint
CREATE INDEX idx_api_ledger_campaign ON api_usage_ledger (campaign_id, created_at);
--> statement-breakpoint
CREATE INDEX idx_api_ledger_request ON api_usage_ledger (request_id);
--> statement-breakpoint
CREATE TABLE api_request_attempts (
  id text PRIMARY KEY,
  idempotency_key text NOT NULL DEFAULT '',
  provider_id text NOT NULL,
  account_id text NOT NULL DEFAULT '',
  tenant_id text NOT NULL DEFAULT '',
  campaign_id text NOT NULL DEFAULT '',
  step_id text NOT NULL DEFAULT '',
  status text NOT NULL,
  error_kind text NOT NULL DEFAULT '',
  http_status integer NOT NULL DEFAULT 0,
  units double precision NOT NULL DEFAULT 0,
  cost_usd double precision NOT NULL DEFAULT 0,
  result_count integer NOT NULL DEFAULT 0,
  ms integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_attempt_status CHECK (status IN ('pending', 'running', 'success', 'empty', 'retry_wait', 'quota_exhausted', 'auth_failed', 'invalid_input', 'terminal_error', 'unknown'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_api_attempt_idem ON api_request_attempts (idempotency_key) WHERE idempotency_key <> '';
--> statement-breakpoint
CREATE INDEX idx_api_attempts_recent ON api_request_attempts (created_at);
--> statement-breakpoint
CREATE TABLE api_routing_policies (
  id text PRIMARY KEY,
  scope text NOT NULL,
  scope_key text NOT NULL,
  primary_provider text NOT NULL DEFAULT '',
  fallback_provider text NOT NULL DEFAULT '',
  policy text NOT NULL DEFAULT 'priority',
  note text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_policy_scope CHECK (scope IN ('provider', 'step')),
  CONSTRAINT api_policy_mode CHECK (policy IN ('priority', 'round_robin', 'rotate', 'quota_first', 'cost_first', 'manual'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_api_policy_scope ON api_routing_policies (scope, scope_key);
--> statement-breakpoint
CREATE TABLE api_alerts (
  id text PRIMARY KEY,
  dedupe_key text NOT NULL UNIQUE,
  provider_id text NOT NULL DEFAULT '',
  account_id text NOT NULL DEFAULT '',
  level integer NOT NULL,
  code text NOT NULL,
  title text NOT NULL,
  detail text NOT NULL DEFAULT '',
  campaign_id text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open',
  occurrences integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT api_alert_status CHECK (status IN ('open', 'resolved')),
  CONSTRAINT api_alert_level CHECK (level BETWEEN 1 AND 5)
);
--> statement-breakpoint
CREATE INDEX idx_api_alerts_open ON api_alerts (status, level, last_seen_at);
--> statement-breakpoint
CREATE TABLE api_cost_attributions (
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT '',
  campaign_id text NOT NULL DEFAULT '',
  step_id text NOT NULL DEFAULT '',
  provider_id text NOT NULL,
  account_id text NOT NULL DEFAULT '',
  request_id text NOT NULL DEFAULT '',
  kind text NOT NULL,
  entity_id text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT '',
  cost_usd double precision NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_cost_kind CHECK (kind IN ('company', 'email', 'person'))
);
--> statement-breakpoint
CREATE INDEX idx_api_cost_window ON api_cost_attributions (created_at);
--> statement-breakpoint
CREATE INDEX idx_api_cost_campaign ON api_cost_attributions (campaign_id, created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_api_cost_entity ON api_cost_attributions (kind, entity_id, request_id) WHERE entity_id <> '' AND request_id <> '';
--> statement-breakpoint
-- Apify 按「实际供应商账户」协调并发与费用：每次 run 记下用的是哪个账户
ALTER TABLE actor_runs ADD COLUMN api_account_id text NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE INDEX idx_actor_runs_api_account ON actor_runs (api_account_id, status);
