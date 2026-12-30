//! The history of readings, in the same SQLite file the JavaScript collector
//! keeps (`~/.usage-hub/usage.db`).
//!
//! Ported from `collector/history.mjs`: the schema, the write rule of
//! `saveRows` and the read of `queryHistory` with its down-sampling. A
//! database written here opens in the JavaScript collector and the reverse.
//! Not ported: compaction of rows older than 31 days, bounded retention
//! pruning, balance readings (`balance_units` is created, never written) and
//! optional cloud display points.

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde::Serialize;

use crate::model::{Card, State};
use crate::source::{home_dir, Env};
use crate::text::{iso, js_date_parse, log_err, now_ms, quota_timestamp, MAX_ISO_MS};

const HOUR_MS: i64 = 3_600_000;
const RAW_BUCKET_SECONDS: i64 = 300;
const RAW_RETENTION_DAYS: i64 = 31;
const RAW_RETENTION_MS: i64 = RAW_RETENTION_DAYS * 86_400_000;
const RESET_DROP_THRESHOLD: f64 = 15.0;
const RESET_DROP_EPSILON: f64 = 1e-9;
const MAX_HISTORY_HOURS: f64 = 87_600.0;
const MAX_RETENTION_DAYS: i64 = 36_500;
const DEFAULT_HISTORY_HOURS: f64 = 168.0;
const RAW_POINT_THRESHOLD: usize = 2_400;
const MAX_RESPONSE_BYTES: usize = 280_000;
const DOWNSAMPLE_LADDER: [i64; 7] = [1_800, 3_600, 7_200, 14_400, 21_600, 43_200, 86_400];

const SCHEMA: &str = "
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS usage_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT NOT NULL,
      window_id TEXT NOT NULL,
      used_percent REAL,
      used_value REAL,
      limit_value REAL,
      remaining_value REAL,
      resets_at TEXT,
      captured_at TEXT NOT NULL,
      capture_bucket INTEGER NOT NULL,
      local_observation TEXT,
      UNIQUE(provider_id, window_id, capture_bucket)
    );
    CREATE INDEX IF NOT EXISTS usage_history_time_idx
      ON usage_history(captured_at);
    CREATE TABLE IF NOT EXISTS balance_units (
      history_id INTEGER PRIMARY KEY REFERENCES usage_history(id) ON DELETE CASCADE,
      captured_at TEXT NOT NULL,
      unit TEXT
    );
    CREATE TABLE IF NOT EXISTS monthly_cycles (
      provider_id TEXT NOT NULL, window_id TEXT NOT NULL,
      starts_at INTEGER, ends_at INTEGER NOT NULL,
      PRIMARY KEY(provider_id, window_id)
    );
";

// The collector looks every minute and a row covers five, so most saves
// repeat what is stored. Those write nothing.
const INSERT: &str = "
    INSERT INTO usage_history (
      provider_id, window_id, used_percent, used_value, limit_value,
      remaining_value, resets_at, captured_at, capture_bucket, local_observation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider_id, window_id, capture_bucket) DO UPDATE SET
      used_percent = excluded.used_percent,
      used_value = excluded.used_value,
      limit_value = excluded.limit_value,
      remaining_value = excluded.remaining_value,
      resets_at = excluded.resets_at,
      captured_at = excluded.captured_at,
      local_observation = excluded.local_observation
    WHERE excluded.captured_at >= captured_at AND (
      (local_observation IS captured_at) != (excluded.local_observation IS NOT NULL)
      OR used_percent IS NOT excluded.used_percent
      OR used_value IS NOT excluded.used_value
      OR limit_value IS NOT excluded.limit_value
      OR remaining_value IS NOT excluded.remaining_value
      OR resets_at IS NOT excluded.resets_at
    )
";

const SELECT: &str = "SELECT provider_id, window_id, used_percent, captured_at FROM usage_history";

/// One point of `/api/history`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub provider_id: String,
    pub window_id: String,
    #[serde(serialize_with = "js_number")]
    pub used_percent: Option<f64>,
    pub captured_at: String,
}

fn js_number<S: serde::Serializer>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
    match value {
        Some(number) if number.fract() == 0.0 && number.abs() < 9.0e15 => serializer.serialize_i64(*number as i64),
        Some(number) => serializer.serialize_f64(*number),
        None => serializer.serialize_none(),
    }
}

/// The answer of `/api/history`, without `generatedAt`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryAnswer {
    #[serde(serialize_with = "js_number")]
    pub hours: Option<f64>,
    pub range: String,
    pub bucket_seconds: i64,
    pub truncated: bool,
    pub oldest_captured_at: Option<String>,
    pub retention_mode: &'static str,
    pub retention_days: Option<i64>,
    pub points: Vec<Point>,
}

/// `USAGE_HUB_HISTORY_DAYS`: a whole number of days from 31 up, else unlimited.
pub fn resolve_retention_days(raw: Option<&str>) -> Option<i64> {
    let trimmed = raw?.trim().to_lowercase();
    if trimmed.is_empty() || !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let parsed: i64 = trimmed.parse().ok()?;
    (parsed >= RAW_RETENTION_DAYS).then_some(parsed.min(MAX_RETENTION_DAYS))
}

struct ParsedWindow {
    hours: Option<f64>,
    range: String,
}

/// `Number(text)` for the query parameter: a plain decimal number.
fn js_number_text(text: &str) -> f64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed.eq_ignore_ascii_case("infinity") || trimmed.eq_ignore_ascii_case("nan") || trimmed.contains('_') {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

/// How JavaScript prints a number inside a template string.
fn js_number_string(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{}", value as i64)
    } else {
        value.to_string()
    }
}

fn parse_history_window(hours: Option<&str>, range: Option<&str>) -> ParsedWindow {
    let range_text = range.map(|text| text.trim().to_lowercase()).unwrap_or_default();
    let hours_text = hours.map(|text| text.trim().to_lowercase()).unwrap_or_default();
    if hours_text == "all" || range_text == "all" {
        return ParsedWindow {
            hours: None,
            range: "all".into(),
        };
    }
    if let Some(hours) = hours.filter(|_| !hours_text.is_empty()) {
        let raw = js_number_text(hours);
        if raw.is_finite() && raw > 0.0 {
            let bounded = raw.clamp(1.0, MAX_HISTORY_HOURS);
            return ParsedWindow {
                hours: Some(bounded),
                range: format!("{}h", js_number_string(bounded)),
            };
        }
    }
    let alias = match range_text.as_str() {
        "24h" | "1d" => Some(24.0),
        "7d" => Some(168.0),
        "30d" => Some(720.0),
        "90d" => Some(2_160.0),
        "1y" | "365d" => Some(8_760.0),
        _ => None,
    };
    match alias {
        Some(bounded) => ParsedWindow {
            hours: Some(bounded),
            range: range_text,
        },
        None => ParsedWindow {
            hours: Some(DEFAULT_HISTORY_HOURS),
            range: "168h".into(),
        },
    }
}

fn payload_fits(points: &[Point]) -> bool {
    points.len() * 90 <= MAX_RESPONSE_BYTES
        && serde_json::to_vec(points).is_ok_and(|bytes| bytes.len() <= MAX_RESPONSE_BYTES)
}

fn trim_to_byte_budget(points: Vec<Point>) -> Vec<Point> {
    let mut used = 2;
    let mut start = points.len();
    for index in (0..points.len()).rev() {
        let item =
            serde_json::to_vec(&points[index]).map_or(0, |bytes| bytes.len()) + usize::from(start < points.len());
        if used + item > MAX_RESPONSE_BYTES {
            break;
        }
        used += item;
        start = index;
    }
    points[start..].to_vec()
}

/// A reset: the reading before it, the one after, and the size of the drop.
type Drop = (usize, usize, f64);

/// Keeps the latest reading of each bucket and both sides of a reset (a drop
/// of 15 points or more), per series.
pub fn downsample_points(rows: &[Point], bucket_seconds: i64, max_resets_per_bucket: Option<usize>) -> Vec<Point> {
    if rows.is_empty() {
        return Vec::new();
    }
    let bucket_ms = bucket_seconds * 1000;
    let mut order: Vec<(&str, &str)> = Vec::new();
    let mut series: HashMap<(&str, &str), Vec<&Point>> = HashMap::new();
    for row in rows {
        let key = (row.provider_id.as_str(), row.window_id.as_str());
        series
            .entry(key)
            .or_insert_with(|| {
                order.push(key);
                Vec::new()
            })
            .push(row);
    }
    let mut kept: Vec<&Point> = Vec::new();
    for key in order {
        let list = &series[&key];
        let slots: Vec<Option<i64>> = list
            .iter()
            .map(|row| js_date_parse(&row.captured_at).map(|ms| ms.div_euclid(bucket_ms)))
            .collect();
        let mut keep = vec![false; list.len()];
        for index in 0..list.len() {
            if slots[index].is_none() || index == list.len() - 1 || slots[index + 1] != slots[index] {
                keep[index] = true;
            }
        }
        let mut drops_by_slot: Vec<(Option<i64>, Vec<Drop>)> = Vec::new();
        let mut last_finite: Option<usize> = None;
        for index in 0..list.len() {
            let Some(percent) = list[index].used_percent.filter(|value| value.is_finite()) else {
                continue;
            };
            if let Some(previous) = last_finite {
                let drop = list[previous].used_percent.unwrap_or(0.0) - percent;
                if drop >= RESET_DROP_THRESHOLD - RESET_DROP_EPSILON {
                    if max_resets_per_bucket.is_none() {
                        keep[previous] = true;
                        keep[index] = true;
                    } else {
                        match drops_by_slot.iter_mut().find(|(slot, _)| *slot == slots[index]) {
                            Some((_, drops)) => drops.push((previous, index, drop)),
                            None => drops_by_slot.push((slots[index], vec![(previous, index, drop)])),
                        }
                    }
                }
            }
            last_finite = Some(index);
        }
        if let Some(limit) = max_resets_per_bucket {
            for (_, mut drops) in drops_by_slot {
                drops.sort_by(|left, right| right.2.partial_cmp(&left.2).unwrap_or(std::cmp::Ordering::Equal));
                for (previous, index, _) in drops.into_iter().take(limit) {
                    keep[previous] = true;
                    keep[index] = true;
                }
            }
        }
        kept.extend(list.iter().zip(&keep).filter(|(_, keep)| **keep).map(|(row, _)| *row));
    }
    kept.sort_by(|left, right| {
        (&left.captured_at, &left.provider_id, &left.window_id).cmp(&(
            &right.captured_at,
            &right.provider_id,
            &right.window_id,
        ))
    });
    kept.into_iter().cloned().collect()
}

fn apply_downsampling(rows: Vec<Point>, span_hours: f64) -> (Vec<Point>, i64, bool) {
    if rows.is_empty() {
        return (rows, RAW_BUCKET_SECONDS, false);
    }
    if span_hours <= 24.0 {
        if payload_fits(&rows) {
            return (rows, RAW_BUCKET_SECONDS, false);
        }
        let total = rows.len();
        let trimmed = trim_to_byte_budget(rows);
        let truncated = trimmed.len() < total;
        return (trimmed, RAW_BUCKET_SECONDS, truncated);
    }
    if span_hours <= 720.0 && rows.len() <= RAW_POINT_THRESHOLD && payload_fits(&rows) {
        return (rows, RAW_BUCKET_SECONDS, false);
    }
    let base = if span_hours <= 168.0 {
        1_800
    } else if span_hours <= 2_160.0 {
        3_600
    } else if span_hours <= 8_760.0 {
        14_400
    } else {
        21_600
    };
    let mut best = Vec::new();
    let mut used_bucket = base;
    for bucket in DOWNSAMPLE_LADDER.into_iter().filter(|seconds| *seconds >= base) {
        best = downsample_points(&rows, bucket, None);
        used_bucket = bucket;
        if payload_fits(&best) {
            return (best, used_bucket, false);
        }
    }
    for max_resets in [1, 0] {
        best = downsample_points(&rows, used_bucket, Some(max_resets));
        if payload_fits(&best) {
            return (best, used_bucket, false);
        }
    }
    let total = best.len();
    let trimmed = trim_to_byte_budget(best);
    let truncated = trimmed.len() < total;
    (trimmed, used_bucket, truncated)
}

pub struct HistoryStore {
    /// None when the database could not be opened: the collector then runs
    /// without history.
    database: Option<Connection>,
    pub retention_days: Option<i64>,
}

fn tighten_permissions(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        let _ = std::fs::set_permissions(PathBuf::from(name), std::fs::Permissions::from_mode(0o600));
    }
}

fn open(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(folder) = path.parent() {
        use std::os::unix::fs::DirBuilderExt;
        let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder);
    }
    let database = Connection::open(path)?;
    tighten_permissions(path);
    // First, so that it covers the statements below: another process that
    // holds the file for a moment is waited for instead of costing the reading.
    database.busy_timeout(std::time::Duration::from_millis(1000))?;
    database.execute_batch(SCHEMA)?;
    let has_origin = database
        .prepare("PRAGMA table_info(usage_history)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .any(|name| name.as_deref() == Ok("local_observation"));
    if !has_origin {
        database.execute_batch("ALTER TABLE usage_history ADD COLUMN local_observation TEXT")?;
    }
    // WAL mode may just have created -wal and -shm siblings; restrict them too.
    tighten_permissions(path);
    Ok(database)
}

impl HistoryStore {
    /// Opens `USAGE_HUB_DB`, or `~/.usage-hub/usage.db`.
    pub fn open(env: &Env) -> HistoryStore {
        let path = env
            .get("USAGE_HUB_DB")
            .map(|path| path.trim())
            .filter(|path| !path.is_empty())
            .map_or_else(
                || Path::new(&home_dir()).join(".usage-hub").join("usage.db"),
                PathBuf::from,
            );
        let retention_days = resolve_retention_days(env.get("USAGE_HUB_HISTORY_DAYS").map(String::as_str));
        match open(&path) {
            Ok(database) => HistoryStore {
                database: Some(database),
                retention_days,
            },
            Err(error) => {
                log_err(&format!(
                    "Usage history store unavailable ({error}); continuing without local history."
                ));
                HistoryStore {
                    database: None,
                    retention_days,
                }
            }
        }
    }

    pub fn available(&self) -> bool {
        self.database.is_some()
    }

    fn retention_mode(&self) -> &'static str {
        if self.retention_days.is_some() {
            "bounded"
        } else {
            "unlimited"
        }
    }

    /// One row per window per five minutes, written only when a value changed.
    pub fn save(&mut self, cards: &[Card], captured_at: i64) -> rusqlite::Result<()> {
        let Some(database) = self.database.as_mut() else {
            return Ok(());
        };
        let end = if (RAW_RETENTION_MS..=MAX_ISO_MS).contains(&captured_at) {
            captured_at
        } else {
            now_ms()
        };
        // Live samples must fall within the 31-day admission window so stale
        // caches cannot inject backdated points.
        let start = end - RAW_RETENTION_MS;
        let transaction = database.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        // Bounded retention (USAGE_HUB_HISTORY_DAYS) drops what is older. The
        // compaction of rows past 31 days into daily ones is not ported.
        if let Some(days) = self.retention_days {
            let cutoff = (end - days * 86_400_000).max(0);
            transaction.execute("DELETE FROM usage_history WHERE captured_at < ?", [iso(cutoff)])?;
        }
        {
            let mut insert = transaction.prepare_cached(INSERT)?;
            for card in cards
                .iter()
                .filter(|card| card.state == State::Ready && !card.id.is_empty())
            {
                let observed = card
                    .updated_at
                    .as_deref()
                    .and_then(quota_timestamp)
                    .filter(|time| *time <= end);
                // A cached reading without its own time must not acquire a new
                // one at each poll and thereby confirm an apparent recovery.
                let cached = matches!(
                    card.source_kind,
                    Some("remote_snapshot" | "local_cache" | "session_log" | "status_line")
                );
                if cached && observed.is_none() {
                    continue;
                }
                let time = observed.unwrap_or(end);
                if !(start..=end).contains(&time) {
                    continue;
                }
                let own = !card.id.contains("--") && !matches!(card.source_kind, Some("remote_snapshot" | "manual"));
                let captured = iso(time);
                for window in card
                    .windows
                    .iter()
                    .filter(|window| !window.id.is_empty() && window.id != "balance")
                {
                    let percent = window
                        .used_percent
                        .filter(|value| value.is_finite() && (0.0..=100.0).contains(value));
                    let finite = |value: Option<f64>| value.filter(|number| number.is_finite());
                    insert.execute(params![
                        card.id,
                        window.id,
                        percent,
                        finite(window.used),
                        finite(window.limit),
                        finite(window.remaining),
                        window.resets_at.as_deref().and_then(quota_timestamp).map(iso),
                        captured,
                        time.div_euclid(300_000),
                        own.then_some(&captured),
                    ])?;
                }
            }
        }
        transaction.commit()
    }

    fn rows(&self, filter: &str, values: &[&dyn rusqlite::ToSql]) -> rusqlite::Result<Vec<Point>> {
        let Some(database) = &self.database else {
            return Ok(Vec::new());
        };
        let mut statement = database.prepare_cached(&format!(
            "{SELECT} WHERE {filter} AND window_id != 'balance' ORDER BY captured_at ASC"
        ))?;
        let rows = statement.query_map(values, |row| {
            Ok(Point {
                provider_id: row.get(0)?,
                window_id: row.get(1)?,
                used_percent: row.get(2)?,
                captured_at: row.get(3)?,
            })
        })?;
        rows.collect()
    }

    pub fn query(
        &self,
        hours: Option<&str>,
        range: Option<&str>,
        since: Option<&str>,
        provider: Option<&str>,
        now: i64,
    ) -> rusqlite::Result<HistoryAnswer> {
        let parsed = parse_history_window(hours, range);
        let provider = provider.map(str::trim).filter(|provider| !provider.is_empty());
        let answer = |points: Vec<Point>, bucket_seconds: i64, truncated: bool, oldest: Option<String>| HistoryAnswer {
            hours: parsed.hours,
            range: parsed.range.clone(),
            bucket_seconds,
            truncated,
            oldest_captured_at: oldest,
            retention_mode: self.retention_mode(),
            retention_days: self.retention_days,
            points,
        };
        let Some(database) = &self.database else {
            return Ok(answer(Vec::new(), RAW_BUCKET_SECONDS, false, None));
        };
        let oldest: Option<String> = match provider {
            Some(provider) => database.query_row(
                "SELECT MIN(captured_at) FROM usage_history WHERE provider_id = ? AND window_id != 'balance'",
                [provider],
                |row| row.get(0),
            )?,
            None => database.query_row(
                "SELECT MIN(captured_at) FROM usage_history WHERE window_id != 'balance'",
                [],
                |row| row.get(0),
            )?,
        };
        let asked = since.and_then(js_date_parse);
        // A future cursor has no readings yet and must never widen the scan.
        if asked.is_some_and(|asked| asked > now) {
            return Ok(answer(Vec::new(), RAW_BUCKET_SECONDS, false, oldest));
        }
        let now_iso = iso(now);
        let from = match parsed.hours {
            None => asked,
            Some(hours) => {
                let period_start = (now as f64 - hours * HOUR_MS as f64).max(0.0) as i64;
                Some(asked.filter(|asked| *asked > period_start).unwrap_or(period_start))
            }
        };
        let from_iso = from.map(iso);
        let rows = match (provider, &from_iso) {
            (Some(provider), Some(from)) => self.rows(
                "provider_id = ? AND captured_at BETWEEN ? AND ?",
                &[&provider, from, &now_iso],
            )?,
            (None, Some(from)) => self.rows("captured_at BETWEEN ? AND ?", &[from, &now_iso])?,
            (Some(provider), None) => self.rows("provider_id = ? AND captured_at <= ?", &[&provider, &now_iso])?,
            (None, None) => self.rows("captured_at <= ?", &[&now_iso])?,
        };
        let span_hours = match parsed.hours {
            Some(hours) => hours,
            None if rows.len() >= 2 => {
                match (
                    js_date_parse(&rows[0].captured_at),
                    js_date_parse(&rows[rows.len() - 1].captured_at),
                ) {
                    (Some(first), Some(last)) => ((last - first) as f64 / HOUR_MS as f64).max(1.0),
                    _ => 24.0,
                }
            }
            None => 1.0,
        };
        let (points, bucket_seconds, truncated) = apply_downsampling(rows, span_hours);
        Ok(answer(points, bucket_seconds, truncated, oldest))
    }

    /// The answer when nothing can be read: no points, the same shape.
    pub fn empty_answer(&self, hours: Option<&str>, range: Option<&str>) -> HistoryAnswer {
        let parsed = parse_history_window(hours, range);
        HistoryAnswer {
            hours: parsed.hours,
            range: parsed.range,
            bucket_seconds: RAW_BUCKET_SECONDS,
            truncated: false,
            oldest_captured_at: None,
            retention_mode: self.retention_mode(),
            retention_days: self.retention_days,
            points: Vec::new(),
        }
    }

    pub fn close(&mut self) {
        self.database = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::antigravity::normalize_usage;

    fn store(name: &str) -> (HistoryStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "burnrings-core-history-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        let env: Env = [(
            "USAGE_HUB_DB".to_string(),
            dir.join("usage.db").to_string_lossy().into_owned(),
        )]
        .into();
        (HistoryStore::open(&env), dir)
    }

    #[test]
    fn writes_one_row_per_window_and_only_on_change() {
        let (mut history, dir) = store("save");
        let now = now_ms();
        let table = |percent: u32| {
            format!("Gemini Models\tWeekly Limit Remaining\t{percent}%\t2099-01-02T21:46:48Z\nGemini Models\tFive Hour Limit Remaining\t90%\t\n")
        };
        let bucket_start = now / 300_000 * 300_000;
        let card = normalize_usage(&table(75), &iso(bucket_start)).expect("card");
        history.save(std::slice::from_ref(&card), now).expect("save");
        history.save(std::slice::from_ref(&card), now).expect("save again");
        let answer = history
            .query(Some("24"), None, None, Some("antigravity"), now)
            .expect("query");
        assert_eq!(answer.points.len(), 2);
        assert_eq!(answer.range, "24h");
        assert_eq!(answer.bucket_seconds, 300);
        assert_eq!(answer.oldest_captured_at.as_deref(), Some(iso(bucket_start).as_str()));
        assert_eq!(answer.retention_mode, "unlimited");
        let weekly = answer
            .points
            .iter()
            .find(|point| point.window_id == "gemini_weekly")
            .expect("weekly");
        assert_eq!(weekly.used_percent, Some(25.0));

        // A later reading in the same five minutes replaces the row.
        let later = normalize_usage(&table(70), &iso(now)).expect("card");
        history.save(std::slice::from_ref(&later), now).expect("save later");
        let answer = history.query(Some("24"), None, None, None, now).expect("query");
        let weekly: Vec<_> = answer
            .points
            .iter()
            .filter(|point| point.window_id == "gemini_weekly")
            .collect();
        assert_eq!(weekly.len(), 1);
        assert_eq!(weekly[0].used_percent, Some(30.0));

        // The origin of an own reading is its own time.
        let database = Connection::open(dir.join("usage.db")).expect("open");
        let same: i64 = database
            .query_row(
                "SELECT count(*) FROM usage_history WHERE local_observation IS captured_at",
                [],
                |row| row.get(0),
            )
            .expect("count");
        assert_eq!(same, 2);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn reads_the_period_asked_for() {
        assert_eq!(parse_history_window(Some("%ZZ"), None).range, "168h");
        assert_eq!(parse_history_window(Some("1.5"), None).range, "1.5h");
        assert_eq!(parse_history_window(None, Some("30D")).hours, Some(720.0));
        assert_eq!(parse_history_window(Some("all"), None).hours, None);
        assert_eq!(parse_history_window(Some("999999"), Some("7d")).range, "87600h");
        assert_eq!(resolve_retention_days(Some("45")), Some(45));
        assert_eq!(resolve_retention_days(Some("7")), None);
    }

    #[test]
    fn down_sampling_keeps_the_last_of_a_bucket_and_both_sides_of_a_reset() {
        let point = |minute: i64, percent: f64| Point {
            provider_id: "antigravity".into(),
            window_id: "gemini_weekly".into(),
            used_percent: Some(percent),
            captured_at: iso(1_800_000_000_000 + minute * 60_000),
        };
        let rows = vec![
            point(0, 10.0),
            point(5, 20.0),
            point(10, 80.0),
            point(15, 2.0),
            point(20, 3.0),
            point(40, 4.0),
        ];
        let kept = downsample_points(&rows, 1_800, None);
        let seen: Vec<f64> = kept.iter().filter_map(|point| point.used_percent).collect();
        assert_eq!(seen, [80.0, 2.0, 3.0, 4.0]);
        assert_eq!(downsample_points(&rows, 1_800, Some(0)).len(), 2);
    }
}
