-- One version per account and UTC day/hour, including empty partitions
-- left by a purge. Separate sequences keep quota changes out of token sync.
-- Version each mutation in its SQLite transaction, even for legacy writers.
CREATE TABLE IF NOT EXISTS sync_partitions (
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('day','hour')),
  bucket TEXT NOT NULL,
  revision INTEGER NOT NULL,
  rollup TEXT,
  PRIMARY KEY(account_id, kind, bucket)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_revisions ON sync_partitions(account_id, kind, revision);
CREATE INDEX IF NOT EXISTS sync_dirty_days ON sync_partitions(account_id, bucket)
  WHERE kind = 'day' AND rollup IS NULL;
INSERT OR IGNORE INTO sync_partitions(account_id, kind, bucket, revision)
  SELECT DISTINCT account_id, 'day', utc_date, 0 FROM sync_daily_usage;
CREATE TRIGGER IF NOT EXISTS sync_day_insert AFTER INSERT ON sync_daily_usage
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (NEW.account_id, 'day', NEW.utc_date,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = NEW.account_id AND kind = 'day'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER IF NOT EXISTS sync_day_update AFTER UPDATE ON sync_daily_usage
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
CREATE TRIGGER IF NOT EXISTS sync_day_delete AFTER DELETE ON sync_daily_usage
WHEN EXISTS (SELECT 1 FROM sync_accounts WHERE id = OLD.account_id)
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (OLD.account_id, 'day', OLD.utc_date,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = OLD.account_id AND kind = 'day'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER IF NOT EXISTS sync_hour_insert AFTER INSERT ON sync_quota_hourly
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (NEW.account_id, 'hour', NEW.hour_bucket,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = NEW.account_id AND kind = 'hour'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER IF NOT EXISTS sync_hour_update AFTER UPDATE ON sync_quota_hourly
WHEN NEW.used_percent IS NOT OLD.used_percent
  OR NEW.remaining_value IS NOT OLD.remaining_value
  OR NEW.unit IS NOT OLD.unit
  OR NEW.resets_at IS NOT OLD.resets_at
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (NEW.account_id, 'hour', NEW.hour_bucket,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = NEW.account_id AND kind = 'hour'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER IF NOT EXISTS sync_hour_delete AFTER DELETE ON sync_quota_hourly
WHEN EXISTS (SELECT 1 FROM sync_accounts WHERE id = OLD.account_id)
BEGIN
  INSERT INTO sync_partitions(account_id, kind, bucket, revision)
    VALUES (OLD.account_id, 'hour', OLD.hour_bucket,
      (SELECT COALESCE(MAX(revision), 0) + 1 FROM sync_partitions WHERE account_id = OLD.account_id AND kind = 'hour'))
    ON CONFLICT(account_id, kind, bucket) DO UPDATE SET revision = excluded.revision, rollup = NULL;
END;
CREATE TRIGGER IF NOT EXISTS sync_day_device BEFORE INSERT ON sync_daily_usage
WHEN NOT EXISTS (SELECT 1 FROM sync_devices WHERE id = NEW.device_id AND account_id = NEW.account_id)
BEGIN
  SELECT RAISE(ABORT, 'sync device revoked');
END;
CREATE TRIGGER IF NOT EXISTS sync_hour_device BEFORE INSERT ON sync_quota_hourly
WHEN NOT EXISTS (SELECT 1 FROM sync_devices WHERE id = NEW.device_id AND account_id = NEW.account_id)
BEGIN
  SELECT RAISE(ABORT, 'sync device revoked');
END;
