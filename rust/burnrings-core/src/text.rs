//! Text and time helpers shared by the core and the sources.
//!
//! Ported from `collector/shared.mjs` (`clampPercent`, `toIsoTime`),
//! `collector/provider-refresh.mjs` (`stripTerminalStyling`,
//! `sanitizeErrorText`) and `collector/billing-cycle.mjs` (`quotaTimestamp`).

use std::io::Write;
use std::sync::LazyLock;

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use regex::{Captures, Regex};

/// `Date.UTC(9999, 11, 31, 23, 59, 59, 999)`.
pub const MAX_ISO_MS: i64 = 253_402_300_799_999;
/// `Number.MAX_SAFE_INTEGER`.
pub const MAX_SAFE_INTEGER: u128 = 9_007_199_254_740_991;

/// `console.log`: a closed pipe must never end the collector.
pub fn log_out(line: &str) {
    let _ = writeln!(std::io::stdout(), "{line}");
}

/// `console.warn` / `console.error`.
pub fn log_err(line: &str) {
    let _ = writeln!(std::io::stderr(), "{line}");
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// `new Date(ms).toISOString()`.
pub fn iso(ms: i64) -> String {
    match Utc.timestamp_millis_opt(ms).single() {
        Some(time) => time.to_rfc3339_opts(SecondsFormat::Millis, true),
        None => String::new(),
    }
}

/// `Math.round`: halves go up, also below zero.
pub fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// One decimal, as the vendors show it. Not a number stays `None`.
pub fn clamp_percent(value: f64) -> Option<f64> {
    if !value.is_finite() {
        return None;
    }
    Some((js_round(value * 10.0) / 10.0).clamp(0.0, 100.0))
}

/// The first `units` UTF-16 code units of a string, as `String.slice(0, n)`.
/// A character that the cut would split is left out whole.
pub fn utf16_prefix(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (index, character) in text.char_indices() {
        used += character.len_utf16();
        if used > units {
            return &text[..index];
        }
    }
    text
}

/// `Date.parse` for the shapes a quota tool prints. RFC 3339 first; then the
/// ISO forms JavaScript also takes (no seconds, date only as UTC, no zone as
/// local time). Anything else is `None`, where V8 would try its legacy parser.
pub fn js_date_parse(text: &str) -> Option<i64> {
    let text = text.trim();
    if let Ok(time) = DateTime::parse_from_rfc3339(text) {
        return Some(time.timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M%:z", "%Y-%m-%dT%H:%MZ"] {
        if let Ok(time) = DateTime::parse_from_str(text, format) {
            return Some(time.timestamp_millis());
        }
        if let Ok(time) = NaiveDateTime::parse_from_str(text, format) {
            return Some(time.and_utc().timestamp_millis());
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M"] {
        if let Ok(time) = NaiveDateTime::parse_from_str(text, format) {
            return Local
                .from_local_datetime(&time)
                .earliest()
                .map(|local| local.timestamp_millis());
        }
    }
    None
}

/// `toIsoTime` for a string.
pub fn to_iso_time(text: &str) -> Option<String> {
    if text.trim().is_empty() {
        return None;
    }
    let ms = js_date_parse(text)?;
    (ms > 0 && ms <= MAX_ISO_MS).then(|| iso(ms))
}

/// `toIsoTime` for a number: seconds below ten billion, milliseconds above.
pub fn to_iso_time_number(value: f64) -> Option<String> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let ms = if value < 10_000_000_000.0 {
        value * 1000.0
    } else {
        value
    };
    if ms <= 0.0 || ms > MAX_ISO_MS as f64 {
        return None;
    }
    // `new Date(x)` drops the fraction of a millisecond.
    Some(iso(ms.trunc() as i64))
}

static STRICT_INSTANT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i-u)^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$",
    )
    .expect("pattern")
});

/// `quotaTimestamp` for a string: a full instant with a zone, or nothing.
pub fn quota_timestamp(text: &str) -> Option<i64> {
    if !STRICT_INSTANT.is_match(text) {
        return None;
    }
    let year: i32 = text.get(0..4)?.parse().ok()?;
    let month: u32 = text.get(5..7)?.parse().ok()?;
    let day: u32 = text.get(8..10)?.parse().ok()?;
    if year < 1970 || NaiveDate::from_ymd_opt(year, month, day).is_none() {
        return None;
    }
    let ms = js_date_parse(text)?;
    (ms > 0 && ms <= MAX_ISO_MS).then_some(ms)
}

static TERMINAL_ESCAPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|\x1b\\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\\\-_]|[\x00-\x08\x0b-\x1f\x7f]")
        .expect("pattern")
});

/// Strips CSI, OSC and 2-byte terminal escapes and control characters other
/// than tab and newline.
pub fn strip_terminal_styling(text: &str) -> String {
    let unified = text.replace("\r\n", "\n").replace('\r', "\n");
    TERMINAL_ESCAPES.replace_all(&unified, "").into_owned()
}

static CREDENTIAL_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?-u:\b)(?:sk-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}|(?-u:\b)Bearer\s+[A-Za-z0-9_.~+/=-]{8,}|(?-u:\b)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*",
    )
    .expect("pattern")
});

// The JavaScript pattern uses a look-behind, which this engine does not have:
// the character before a path is captured and put back instead.
static LOCAL_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"(?:file://|(?P<before>^|[^A-Za-z0-9_./~-]))"#,
        r#"(?:~|/(?:Users|home|root|private|var|tmp|opt|usr|mnt|Volumes|Applications|Library|System))"#,
        r#"/[^\s"'`,;:)]*"#,
        r#"|(?-u:\b)[A-Za-z]:\\[^\s"'`,;)]*"#,
    ))
    .expect("pattern")
});

static EMAIL_ADDRESS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[^\s"'<>(=:/]+@[^\s"'<>)=:/]+\.[A-Za-z]{2,}"#).expect("pattern"));

fn is_name_character(character: char) -> bool {
    character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | '-')
}

/// Replaces the home folder by `~` where it stands as a whole path part.
fn replace_home(line: &str, home: &str) -> String {
    if home.len() <= 1 {
        return line.to_string();
    }
    let mut result = String::with_capacity(line.len());
    let mut rest = line;
    let mut before: Option<char> = None;
    while let Some(found) = rest.find(home) {
        let head = &rest[..found];
        let after = rest[found + home.len()..].chars().next();
        let previous = head.chars().next_back().or(before);
        result.push_str(head);
        if previous.is_some_and(is_name_character) || after.is_some_and(is_name_character) {
            result.push_str(home);
        } else {
            result.push('~');
        }
        before = home.chars().next_back();
        rest = &rest[found + home.len()..];
    }
    result.push_str(rest);
    result
}

/// What a card or the log may say about a failure: the first line, without
/// paths, account names or credentials, cut to `max_length` UTF-16 units.
pub fn sanitize_error_text(text: &str, max_length: usize, home: &str) -> String {
    let cleaned = strip_terminal_styling(text);
    let Some(first_line) = cleaned.split('\n').map(str::trim).find(|line| !line.is_empty()) else {
        return String::new();
    };
    let without_home = replace_home(first_line, home);
    let without_tokens = CREDENTIAL_TOKEN.replace_all(&without_home, "[credential]");
    let without_paths = LOCAL_PATH.replace_all(&without_tokens, |found: &Captures| {
        format!("{}[path]", found.name("before").map_or("", |m| m.as_str()))
    });
    let redacted = EMAIL_ADDRESS.replace_all(&without_paths, "[account]");
    utf16_prefix(&redacted, max_length).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_like_javascript() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(clamp_percent(100.0 - 99.94), Some(0.1));
        assert_eq!(clamp_percent(120.0), Some(100.0));
        assert_eq!(clamp_percent(f64::NAN), None);
    }

    #[test]
    fn reads_the_times_the_cli_prints() {
        assert_eq!(
            to_iso_time("2026-12-23T04:40:00Z").as_deref(),
            Some("2026-12-23T04:40:00.000Z")
        );
        assert_eq!(
            to_iso_time("2026-12-23T04:40:00.5+08:00").as_deref(),
            Some("2026-12-22T20:40:00.500Z")
        );
        assert_eq!(to_iso_time("2031-06-01").as_deref(), Some("2031-06-01T00:00:00.000Z"));
        assert_eq!(to_iso_time("soon"), None);
        assert_eq!(to_iso_time(""), None);
        assert_eq!(
            to_iso_time_number(1_800_000_000.0).as_deref(),
            Some("2027-01-15T08:00:00.000Z")
        );
    }

    #[test]
    fn strips_styling() {
        assert_eq!(
            strip_terminal_styling("\x1b[32mGemini\x1b[0m\tA\r\nB\rC"),
            "Gemini\tA\nB\nC"
        );
        assert_eq!(strip_terminal_styling("\x1b]0;title\x07x\x00y"), "xy");
    }

    #[test]
    fn redacts_error_text() {
        let home = "/Users/person";
        assert_eq!(
            sanitize_error_text(
                "\n  failed at /Users/person/.gemini/token for someone@example.com\nmore",
                160,
                home
            ),
            "failed at [path] for [account]"
        );
        assert_eq!(
            sanitize_error_text("Bearer abcdefgh12345678 sk-abcdefgh1234", 160, home),
            "[credential] [credential]"
        );
        assert_eq!(
            sanitize_error_text("see (/tmp/x.log) now", 160, home),
            "see ([path]) now"
        );
        assert_eq!(sanitize_error_text("x".repeat(200).as_str(), 160, home).len(), 160);
    }

    #[test]
    fn strict_instants_only() {
        assert!(quota_timestamp("2027-01-02T21:46:48.000Z").is_some());
        assert!(quota_timestamp("2027-01-02").is_none());
        assert!(quota_timestamp("2027-02-30T00:00:00Z").is_none());
    }
}
