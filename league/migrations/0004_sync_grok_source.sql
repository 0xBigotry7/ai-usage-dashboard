-- Run as one D1 migration, after 0003. The CHECK cannot be altered in place.
-- Dropping the old table also drops its triggers, so they are created again.
-- Copying changes no counter: day versions and rollups stay valid.
CREATE TABLE sync_daily_usage_v2 (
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
CREATE TRIGGER sync_day_insert AFTER INSERT ON sync_daily_usage
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (NEW.account_id, 'day', NEW.utc_date,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = NEW.account_id AND kind = 'day'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER sync_day_update AFTER UPDATE ON sync_daily_usage
WHEN NEW.total_tokens IS NOT OLD.total_tokens
  OR NEW.input_tokens IS NOT OLD.input_tokens
  OR NEW.cached_tokens IS NOT OLD.cached_tokens
  OR NEW.cache_write_tokens IS NOT OLD.cache_write_tokens
  OR NEW.output_tokens IS NOT OLD.output_tokens
  OR NEW.reasoning_tokens IS NOT OLD.reasoning_tokens
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (NEW.account_id, 'day', NEW.utc_date,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = NEW.account_id AND kind = 'day'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER sync_day_delete AFTER DELETE ON sync_daily_usage
WHEN EXISTS (SELECT 1 FROM sync_accounts WHERE id = OLD.account_id)
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (OLD.account_id, 'day', OLD.utc_date,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = OLD.account_id AND kind = 'day'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER sync_day_device BEFORE INSERT ON sync_daily_usage
WHEN NOT EXISTS (SELECT 1 FROM sync_devices WHERE id = NEW.device_id AND account_id = NEW.account_id)
BEGIN
  SELECT RAISE(ABORT, 'sync device revoked');
END;
