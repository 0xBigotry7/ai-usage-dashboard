-- Run as one D1 migration. The original CHECK cannot be altered in place.
-- Only the history table is rebuilt. It references accounts, never devices.
CREATE TABLE sync_daily_usage_v2 (
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  utc_date TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('codex', 'claude', 'kimi', 'antigravity', 'opencode', 'gemini-cli', 'qwen-code', 'command-code')),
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
INSERT INTO sync_daily_usage_v2 (
  account_id, device_id, utc_date, source, model, session_hash,
  total_tokens, input_tokens, cached_tokens, cache_write_tokens, output_tokens,
  reasoning_tokens, updated_at
)
SELECT
  account_id, device_id, utc_date, source, model, session_hash,
  total_tokens, input_tokens, cached_tokens, cache_write_tokens, output_tokens,
  reasoning_tokens, updated_at
FROM sync_daily_usage;
DROP TABLE sync_daily_usage;
ALTER TABLE sync_daily_usage_v2 RENAME TO sync_daily_usage;
CREATE INDEX sync_daily_usage_account_date ON sync_daily_usage(account_id, utc_date);
