-- Additive D1 schema for opt-in Cloud Sync & persistent accounts.
-- Never stores prompts, message text, file paths, API keys, raw session IDs, or hostnames.
CREATE TABLE IF NOT EXISTS sync_accounts (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL COLLATE NOCASE UNIQUE,
  provider TEXT NOT NULL DEFAULT 'recovery' CHECK(provider IN ('recovery', 'github', 'google', 'email')),
  provider_sub TEXT,
  provider_handle TEXT,
  handle_custom INTEGER NOT NULL DEFAULT 0 CHECK(handle_custom IN (0, 1)),
  avatar_url TEXT,
  recovery_hash TEXT,
  recovery_salt TEXT,
  member_digest TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider, provider_sub)
);
CREATE TABLE IF NOT EXISTS sync_devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_devices_account ON sync_devices(account_id);
CREATE TABLE IF NOT EXISTS sync_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES sync_devices(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_sessions_account ON sync_sessions(account_id);
CREATE INDEX IF NOT EXISTS sync_sessions_device ON sync_sessions(device_id);
CREATE INDEX IF NOT EXISTS sync_sessions_expires ON sync_sessions(expires_at);
CREATE TABLE IF NOT EXISTS sync_oauth_states (
  state_hash TEXT PRIMARY KEY,
  device_label TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'unknown',
  callback_url TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_oauth_states_expires ON sync_oauth_states(expires_at);
CREATE TABLE IF NOT EXISTS sync_oauth_handoffs (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  device_label TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_oauth_handoffs_expires ON sync_oauth_handoffs(expires_at);
CREATE TABLE IF NOT EXISTS sync_daily_usage (
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  utc_date TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('codex', 'claude', 'kimi', 'antigravity', 'opencode', 'gemini-cli', 'qwen-code', 'command-code', 'grok')),
  model TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  total_tokens INTEGER NOT NULL CHECK(total_tokens BETWEEN 1 AND 1000000000000),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens BETWEEN 0 AND 1000000000000),
  cached_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cached_tokens BETWEEN 0 AND 1000000000000),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_tokens BETWEEN 0 AND 1000000000000),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens BETWEEN 0 AND 1000000000000),
  reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reasoning_tokens BETWEEN 0 AND 1000000000000),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_id, utc_date, source, model, session_hash)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_daily_usage_account_date ON sync_daily_usage(account_id, utc_date);
CREATE TABLE IF NOT EXISTS sync_quota_hourly (
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  hour_bucket INTEGER NOT NULL CHECK(hour_bucket >= 0 AND hour_bucket <= 10000000),
  used_percent REAL CHECK(used_percent IS NULL OR (used_percent >= 0 AND used_percent <= 100)),
  remaining_value REAL CHECK(remaining_value IS NULL OR (remaining_value >= 0 AND remaining_value <= 1000000000000)),
  unit TEXT,
  resets_at TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_id, provider_id, window_id, hour_bucket)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_quota_hourly_account_bucket ON sync_quota_hourly(account_id, hour_bucket);
CREATE TABLE IF NOT EXISTS sync_email_otps (
  email_hash TEXT PRIMARY KEY,
  code_hash TEXT,
  code_salt TEXT,
  requested_handle TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0 AND attempts <= 5),
  send_count INTEGER NOT NULL DEFAULT 1 CHECK(send_count >= 1),
  window_started_at INTEGER NOT NULL,
  last_sent_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_email_otps_expires ON sync_email_otps(expires_at);
