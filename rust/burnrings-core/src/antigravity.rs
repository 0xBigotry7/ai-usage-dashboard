//! The Antigravity source.
//!
//! Ported from `collector/providers/antigravity.mjs`, with its local readers
//! from `collector/collection-method.mjs` (`localReading`, `withPassiveLogs`).
//!
//! Account safety, as in the JavaScript adapter: no network request is made
//! and no sign-in material is opened. The only contact with the vendor is the
//! CLI's own quota command, `<USAGE_HUB_AGY_BIN> usage`, started with a
//! whitelisted environment. Nothing the CLI prints is logged except a line
//! that was not understood, and that goes through the redaction first.

use std::collections::HashSet;
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use regex::Regex;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use crate::model::{Card, Identity, State, TokenUsage, Window};
use crate::source::{env_value, home_dir, home_of, hostname, BoxFuture, Env, Field, Source};
use crate::statusline::{card_from_snapshot, default_quota_path};
use crate::text::{
    clamp_percent, iso, js_date_parse, log_err, now_ms, sanitize_error_text, strip_terminal_styling, to_iso_time,
    to_iso_time_number, utf16_prefix,
};
use crate::tokens;

pub const IDENTITY: Identity = Identity {
    id: "antigravity",
    name: "Antigravity",
    short_name: "AG",
    accent: "#94b9ff",
};
const AUTH_MESSAGE: &str = "Open agy to finish signing in before the next refresh.";
const SOURCE: &str = "Antigravity CLI quota";

struct Group {
    id: &'static str,
    label: &'static str,
    /// The short name for the card.
    name: &'static str,
    /// The brand whose colour the group takes.
    brand: Option<&'static str>,
}

// The second group is named after what it holds today: the CLI still calls it
// "Claude and GPT models" but lists only Claude models in it.
const GROUPS: [Group; 2] = [
    Group {
        id: "gemini",
        label: "Gemini models",
        name: "Gemini",
        brand: None,
    },
    Group {
        id: "3p",
        label: "Claude and GPT models",
        name: "Claude",
        brand: Some("claude"),
    },
];

fn known_group(name: &str) -> Option<usize> {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("gemini") {
        Some(0)
    } else if lower.contains("claude and gpt") {
        Some(1)
    } else {
        None
    }
}

/// `(id suffix, label, seconds)`, tested in this order.
fn span(limit_name: &str) -> Option<(&'static str, &'static str, i64)> {
    let lower = limit_name.to_ascii_lowercase();
    if lower.contains("weekly") {
        Some(("weekly", "Weekly", 604_800))
    } else if lower.contains("five hour") {
        Some(("5h", "5 hours", 18_000))
    } else {
        None
    }
}

/// `^\d+(\.\d+)?%$`, as a number.
fn remaining_percent(text: &str) -> Option<f64> {
    let number = text.strip_suffix('%')?;
    let (whole, fraction) = match number.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (number, None),
    };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|part| !digits(part)) {
        return None;
    }
    number
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && (0.0..=100.0).contains(value))
}

/// An unknown group's id: lower case, every run of other characters a `_`,
/// one `_` off each end.
fn group_id(name: &str) -> String {
    let mut id = String::new();
    for character in name.to_lowercase().chars() {
        if character.is_ascii_lowercase() || character.is_ascii_digit() {
            id.push(character);
        } else if !id.ends_with('_') {
            id.push('_');
        }
    }
    let id = id.strip_prefix('_').unwrap_or(&id);
    id.strip_suffix('_').unwrap_or(id).to_string()
}

// `agy usage` prints one tab-separated line per limit:
//   Gemini Models<TAB>Weekly Limit Remaining<TAB>100%<TAB>2026-12-23T04:40:00Z
// The reset column is empty while a limit has not been touched.
fn parse_limit(line: &str) -> Option<Window> {
    let mut cells = line.split('\t').map(str::trim);
    let group_name = utf16_prefix(cells.next().unwrap_or(""), 80);
    let limit_name = cells.next().unwrap_or("");
    let remaining = remaining_percent(cells.next().unwrap_or(""))?;
    let reset_text = cells.next().unwrap_or("");
    let (suffix, span_label, seconds) = span(limit_name)?;
    if group_name.is_empty() {
        return None;
    }
    let known = known_group(group_name);
    let id = match known {
        Some(index) => GROUPS[index].id.to_string(),
        None => group_id(group_name),
    };
    if id.is_empty() {
        return None;
    }
    Some(Window {
        id: format!("{id}_{suffix}"),
        label: format!(
            "{} · {span_label}",
            known.map_or(group_name, |index| GROUPS[index].label)
        ),
        duration_seconds: seconds,
        resets_at: to_iso_time(reset_text),
        used_percent: clamp_percent(100.0 - remaining),
        used: None,
        limit: None,
        remaining: None,
        // Each group is an allowance of its own: see gauge.rs.
        group: known.map_or(group_name, |index| GROUPS[index].name).to_string(),
        group_brand: known.and_then(|index| GROUPS[index].brand).map(str::to_string),
        group_rank: known.map_or(GROUPS.len(), |index| index) as i64,
    })
}

// Lines of the table that were not understood, each reported once: a limit
// that goes missing from the card must leave a trace of why.
static REPORTED_LINES: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

fn parse_line(line: &str) -> Option<Window> {
    let limit = parse_limit(line);
    if limit.is_none() && !line.trim().is_empty() {
        if let Ok(mut reported) = REPORTED_LINES.lock() {
            if !reported.contains(line) && reported.len() < 50 {
                reported.insert(line.to_string());
                log_err(&format!(
                    "agy usage printed a line that was not understood: {}",
                    sanitize_error_text(line, 160, &home_dir())
                ));
            }
        }
    }
    limit
}

/// The card for what `agy usage` printed, or the reason there is none.
pub fn normalize_usage(output: &str, updated_at: &str) -> Result<Card, String> {
    let mut windows: Vec<Window> = Vec::new();
    for window in strip_terminal_styling(output).split('\n').filter_map(parse_line) {
        // A limit printed twice: the last line counts, where the first stood.
        match windows.iter_mut().find(|known| known.id == window.id) {
            Some(known) => *known = window,
            None => windows.push(window),
        }
    }
    // The dashboards headline the last window, so weekly limits go after the
    // 5-hour ones and the tightest weekly limit goes last.
    windows.sort_by(|left, right| {
        left.duration_seconds.cmp(&right.duration_seconds).then(
            left.used_percent
                .partial_cmp(&right.used_percent)
                .unwrap_or(std::cmp::Ordering::Equal),
        )
    });
    if windows.is_empty() {
        return Err("agy usage did not report any quota limits.".to_string());
    }
    let mut card = Card::base(&IDENTITY, State::Ready, SOURCE, Some(updated_at.to_string()));
    card.source_kind = Some("cli");
    card.host = Some(hostname());
    card.message = windows
        .iter()
        .any(|window| window.resets_at.is_none() && window.used_percent == Some(0.0))
        .then(|| "Fully available windows can have no active reset yet.".to_string());
    card.windows = windows;
    card.token_usage = Some(None);
    Ok(card)
}

// How the CLI says that nobody is signed in. Whole phrases: single words such
// as "auth" are also in "certificate signed by unknown authority".
static NOT_SIGNED_IN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\bnot (signed|logged) in\b|\b(sign|log)[- ]?in (is )?required\b|\bplease (sign|log) in\b|\bunauthenticated\b|\bfinish onboarding\b")
        .expect("pattern")
});

const TIME_LIMIT: Duration = Duration::from_secs(25);
// Far more than the table of limits can be. In UTF-16 units, as JavaScript counts.
const OUTPUT_LIMIT: usize = 65_536;

#[derive(Debug, PartialEq)]
pub enum UsageError {
    /// The path is not a program: nothing there, a folder, not executable.
    NotAProgram,
    NotSignedIn,
    Failed(String),
}

// The environment handed to a vendor's own CLI: enough to find its sign-in
// and reach the network, and nothing else.
const CLIENT_ENV_KEYS: [&str; 13] = [
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

pub fn client_environment(env: &Env) -> Env {
    let mut result = Env::new();
    result.insert("HOME".into(), home_of(env));
    result.insert(
        "PATH".into(),
        env.get("PATH")
            .filter(|path| !path.is_empty())
            .cloned()
            .unwrap_or_else(|| "/usr/bin:/bin".into()),
    );
    for key in CLIENT_ENV_KEYS {
        if let Some(value) = env.get(key).filter(|value| !value.trim().is_empty()) {
            result.insert(key.to_string(), value.clone());
        }
    }
    result
}

struct TooMuch;

async fn read_capped(mut pipe: impl AsyncRead + Unpin) -> Result<Vec<u8>, TooMuch> {
    let mut said = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = pipe.read(&mut chunk).await.unwrap_or(0);
        if read == 0 {
            return Ok(said);
        }
        said.extend_from_slice(&chunk[..read]);
        if String::from_utf8_lossy(&said).encode_utf16().count() > OUTPUT_LIMIT {
            return Err(TooMuch);
        }
    }
}

/// Stops the tool and whatever it started: it leads its own process group.
fn kill_group(pid: Option<u32>) {
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::Pid;
    if let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()).filter(|pid| *pid > 0) {
        let _ = killpg(Pid::from_raw(pid), Signal::SIGKILL);
    }
}

fn spawn_error_code(error: &std::io::Error) -> String {
    let name = error
        .raw_os_error()
        .map(nix::errno::Errno::from_raw)
        .map_or_else(|| "UNKNOWN".to_string(), |errno| format!("{errno:?}"));
    name
}

/// Runs `<binary> usage` and returns what it printed.
pub async fn run_usage(binary: &str, env: &Env) -> Result<String, UsageError> {
    let home = home_dir();
    let fail = |reason: String| UsageError::Failed(format!("agy usage failed: {reason}"));
    let mut command = Command::new(binary);
    command
        .arg("usage")
        .current_dir(std::env::temp_dir())
        .env_clear()
        .envs(client_environment(env))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // A group of its own: a time limit must also stop any workers started
        // by a wrapper, without signalling the collector.
        .process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            use std::io::ErrorKind::{NotADirectory, NotFound, PermissionDenied};
            return Err(if matches!(error.kind(), NotFound | PermissionDenied | NotADirectory) {
                UsageError::NotAProgram
            } else {
                // Shaped like Node's message, which the redaction then cuts.
                fail(sanitize_error_text(
                    &format!("spawn {binary} {}", spawn_error_code(&error)),
                    160,
                    &home,
                ))
            });
        }
    };
    let pid = child.id();
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        kill_group(pid);
        return Err(fail("no output pipes".to_string()));
    };
    // Answered when the limit passes and not when the tool is seen to end: a
    // process of its own that it left holding the output would keep that
    // from ever coming.
    let finished = tokio::time::timeout(TIME_LIMIT, async {
        let said = tokio::try_join!(read_capped(stdout), read_capped(stderr))?;
        Ok::<_, TooMuch>((said, child.wait().await))
    })
    .await;
    let ((stdout, stderr), status) = match finished {
        Err(_) => {
            kill_group(pid);
            return Err(fail(format!("no answer within {} seconds", TIME_LIMIT.as_secs())));
        }
        Ok(Err(TooMuch)) => {
            kill_group(pid);
            return Err(fail("more output than a list of limits".to_string()));
        }
        Ok(Ok(result)) => result,
    };
    let stdout = String::from_utf8_lossy(&stdout).into_owned();
    let stderr = String::from_utf8_lossy(&stderr).into_owned();
    // The CLI can ask for a sign-in and still exit with 0.
    if NOT_SIGNED_IN.is_match(&strip_terminal_styling(&stderr))
        || NOT_SIGNED_IN.is_match(&strip_terminal_styling(&stdout))
    {
        return Err(UsageError::NotSignedIn);
    }
    let status = status.map_err(|error| fail(sanitize_error_text(&error.to_string(), 160, &home)))?;
    if status.code() == Some(0) {
        return Ok(stdout);
    }
    // Keep what the CLI said: it is the only clue to why a reading failed.
    let said = sanitize_error_text(if stderr.is_empty() { &stdout } else { &stderr }, 160, &home);
    if !said.is_empty() {
        return Err(fail(said));
    }
    use std::os::unix::process::ExitStatusExt;
    Err(fail(match (status.signal(), status.code()) {
        (Some(signal), _) => format!(
            "ended by {}",
            nix::sys::signal::Signal::try_from(signal)
                .map_or_else(|_| format!("signal {signal}"), |name| name.as_str().to_string())
        ),
        (None, Some(code)) => format!("exit code {code}"),
        (None, None) => "exit code null".to_string(),
    }))
}

fn error_card(state: State, message: &str, retryable: bool, updated_at: &str) -> Card {
    let mut card = Card::base(&IDENTITY, state, SOURCE, Some(updated_at.to_string()));
    card.message = Some(message.to_string());
    card.retryable = Some(retryable);
    card
}

// Only the user can mend the setting, so this is not retried.
fn needs_setup(message: &str, updated_at: &str) -> Card {
    error_card(State::NeedsConfiguration, message, false, updated_at)
}

// Only the default local CLI account owns ~/.gemini/antigravity-cli/conversations.
// Remote snapshots, saved quota files, and extra accounts must never claim these logs.
fn is_default_local_cli_account(card: &Card, env: &Env) -> bool {
    card.source_kind == Some("cli")
        && !card.id.contains("--")
        && env_value(env, "USAGE_HUB_ANTIGRAVITY_ACCOUNT").is_none()
        && env_value(env, "USAGE_HUB_ACCOUNT_KEY").is_none()
}

async fn session_log_tokens(env: &Env, windows: &[Window], now: i64) -> Vec<TokenUsage> {
    let (env, windows) = (env.clone(), windows.to_vec());
    match tokio::task::spawn_blocking(move || tokens::estimate_session_log_tokens(&env, &windows, now)).await {
        Ok(estimates) => estimates,
        Err(_) => {
            log_err("Antigravity session-log token estimate failed: unknown error");
            Vec::new()
        }
    }
}

pub async fn with_local_tokens(mut card: Card, env: &Env) -> Card {
    if !is_default_local_cli_account(&card, env) {
        card.token_usage = Some(card.token_usage.flatten());
        card.token_estimates = Some(card.token_estimates.unwrap_or_default());
        return card;
    }
    let estimates = session_log_tokens(env, &card.windows, now_ms()).await;
    card.token_usage = Some(tokens::preferred(&estimates));
    card.token_estimates = Some(estimates);
    card
}

pub async fn collect_usage(env: &Env) -> Card {
    let updated_at = iso(now_ms());
    let Some(binary) = env_value(env, "USAGE_HUB_AGY_BIN") else {
        return needs_setup("Antigravity is not configured.", &updated_at);
    };
    // `agy usage` does not say which Google AI plan the account is on.
    let plan = env_value(env, "USAGE_HUB_ANTIGRAVITY_PLAN")
        .map(|plan| utf16_prefix(plan, 40).to_string())
        .filter(|plan| !plan.is_empty());
    let answer = match run_usage(binary, env).await {
        Ok(output) => normalize_usage(&output, &updated_at).map_err(UsageError::Failed),
        Err(error) => Err(error),
    };
    match answer {
        Ok(mut card) => {
            card.plan = plan;
            with_local_tokens(card, env).await
        }
        Err(UsageError::NotAProgram) => needs_setup(
            "USAGE_HUB_AGY_BIN does not point to a program that can be run.",
            &updated_at,
        ),
        Err(UsageError::NotSignedIn) => error_card(State::AuthError, AUTH_MESSAGE, false, &updated_at),
        Err(UsageError::Failed(message)) => error_card(State::Error, &message, true, &updated_at),
    }
}

/// A JSON file that is a regular file of at most `max_size` bytes.
fn snapshot(path: &std::path::Path, max_size: u64) -> Option<Value> {
    let info = std::fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() > max_size {
        return None;
    }
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

static ORCA_REPORTED: std::sync::Once = std::sync::Once::new();

/// A reading that is already on this computer: the status-line snapshot, or
/// the file `USAGE_HUB_ANTIGRAVITY_QUOTA_FILE` names. Nothing is run.
pub fn local_reading(env: &Env, now: i64) -> Option<Card> {
    let Some(selected) = env_value(env, "USAGE_HUB_ANTIGRAVITY_QUOTA_FILE") else {
        return card_from_snapshot(&IDENTITY, &snapshot(&default_quota_path(&home_of(env)), 4096)?, now);
    };
    let data = snapshot(std::path::Path::new(selected), 8 * 1024 * 1024)?;
    if truthy(data.get("limits")) {
        return card_from_snapshot(&IDENTITY, &data, now);
    }
    if truthy(data.get("series")) {
        // An Orca export (collector/orca-antigravity.mjs): not part of the spike.
        ORCA_REPORTED.call_once(|| log_err("Antigravity: Orca exports are not read by this build."));
        return None;
    }
    let updated_at = match data.get("capturedAt") {
        Some(Value::Number(number)) => to_iso_time_number(number.as_f64()?),
        Some(Value::String(text)) => to_iso_time(text),
        _ => None,
    }?;
    if js_date_parse(&updated_at)? > now {
        return None;
    }
    let report = data.get("report").and_then(Value::as_str).unwrap_or("");
    let mut card = normalize_usage(report, &updated_at).ok()?;
    card.source = "Local usage snapshot".to_string();
    card.source_kind = Some("local_cache");
    Some(card)
}

pub struct Antigravity;

impl Source for Antigravity {
    fn identity(&self) -> Identity {
        IDENTITY
    }

    fn fields(&self) -> &'static [Field] {
        &[
            Field {
                key: "USAGE_HUB_AGY_BIN",
                kind: "executable",
            },
            Field {
                key: "USAGE_HUB_ANTIGRAVITY_QUOTA_FILE",
                kind: "file",
            },
        ]
    }

    fn extra_revision_keys(&self) -> &'static [&'static str] {
        &["USAGE_HUB_ANTIGRAVITY_PLAN", "USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE"]
    }

    fn configured(&self, env: &Env) -> bool {
        env_value(env, "USAGE_HUB_AGY_BIN").is_some()
            || env_value(env, "USAGE_HUB_ANTIGRAVITY_QUOTA_FILE").is_some()
            || default_quota_path(&home_of(env)).exists()
            || tokens::conversations_dir(env).exists()
    }

    fn can_query(&self, env: &Env) -> bool {
        env_value(env, "USAGE_HUB_AGY_BIN").is_some()
    }

    fn collect<'a>(&'a self, env: &'a Env) -> BoxFuture<'a, Card> {
        Box::pin(collect_usage(env))
    }

    fn local_reading<'a>(&'a self, env: &'a Env, now: i64) -> BoxFuture<'a, Option<Card>> {
        Box::pin(async move { local_reading(env, now) })
    }

    fn passive_logs<'a>(&'a self, env: &'a Env, windows: &'a [Window], now: i64) -> BoxFuture<'a, Vec<TokenUsage>> {
        Box::pin(session_log_tokens(env, windows, now))
    }

    fn can_refresh_early(&self, env: &Env) -> bool {
        env_value(env, "USAGE_HUB_ANTIGRAVITY_QUOTA_FILE").is_none() && self.can_query(env)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-22T00:00:00.000Z";

    // tests/provider-http.test.mjs:66 and :124
    #[test]
    fn reads_the_table_orders_it_and_names_the_groups() {
        let output = "Gemini Models\tWeekly Limit Remaining\t75%\t2027-01-02T21:46:48Z\n\
            Gemini Models\tFive Hour Limit Remaining\t89%\t2026-12-30T20:01:00Z\n\
            Claude and GPT Models\tWeekly Limit Remaining\t100%\t\n\
            Claude and GPT Models\tFive Hour Limit Remaining\t100%\t\n";
        let card = normalize_usage(output, AT).expect("card");
        let ids: Vec<&str> = card.windows.iter().map(|window| window.id.as_str()).collect();
        assert_eq!(ids, ["3p_5h", "gemini_5h", "3p_weekly", "gemini_weekly"]);
        assert_eq!(card.windows[3].used_percent, Some(25.0));
        assert_eq!(card.windows[3].resets_at.as_deref(), Some("2027-01-02T21:46:48.000Z"));
        assert_eq!(card.windows[3].label, "Gemini models · Weekly");
        assert_eq!(card.windows[0].label, "Claude and GPT models · 5 hours");
        assert_eq!(card.windows[0].group, "Claude");
        assert_eq!(card.windows[0].group_brand.as_deref(), Some("claude"));
        assert_eq!(card.windows[0].group_rank, 1);
        assert_eq!(card.windows[0].resets_at, None);
        assert_eq!(
            card.message.as_deref(),
            Some("Fully available windows can have no active reset yet.")
        );
        assert_eq!(
            (card.source.as_str(), card.source_kind, card.state),
            (SOURCE, Some("cli"), State::Ready)
        );
        assert_eq!(card.updated_at.as_deref(), Some(AT));
    }

    #[test]
    fn takes_an_unknown_group_coloured_output_and_a_repeated_line() {
        let output = "\x1b[1mNew Fancy-Models!\x1b[0m\tWeekly Limit Remaining\t40.25%\tsoon\r\n\
            Gemini Models\tWeekly Limit Remaining\t10%\t2027-01-02T21:46:48Z\r\n\
            Gemini Models\tWeekly Limit Remaining\t60%\t2027-01-02T21:46:48Z\r\n\
            Gemini Models\tDaily Limit Remaining\t60%\t\n\
            Gemini Models\tWeekly Limit Remaining\t160%\t\n\
            \tWeekly Limit Remaining\t60%\t\n\
            !!!\tWeekly Limit Remaining\t60%\t\n";
        let card = normalize_usage(output, AT).expect("card");
        let seen: Vec<(&str, Option<f64>)> = card
            .windows
            .iter()
            .map(|window| (window.id.as_str(), window.used_percent))
            .collect();
        assert_eq!(
            seen,
            [("gemini_weekly", Some(40.0)), ("new_fancy_models_weekly", Some(59.8))]
        );
        let unknown = &card.windows[1];
        assert_eq!(unknown.label, "New Fancy-Models! · Weekly");
        assert_eq!(
            (
                unknown.group.as_str(),
                unknown.group_brand.as_deref(),
                unknown.group_rank
            ),
            ("New Fancy-Models!", None, 2)
        );
        assert_eq!(unknown.resets_at, None);
        assert_eq!(card.message, None);
    }

    #[test]
    fn no_limit_is_an_error() {
        assert_eq!(
            normalize_usage("Welcome to agy\n", AT).unwrap_err(),
            "agy usage did not report any quota limits."
        );
    }

    #[test]
    fn hands_the_tool_only_a_whitelisted_environment() {
        let env: Env = [
            ("HOME", "/h"),
            ("PATH", "/bin"),
            ("LANG", "en"),
            ("HTTPS_PROXY", "http://127.0.0.1:1"),
            ("OPENAI_ADMIN_KEY", "secret"),
            ("USAGE_HUB_AGY_BIN", "/x"),
            ("TMPDIR", "  "),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
        let mut keys: Vec<String> = client_environment(&env).into_keys().collect();
        keys.sort();
        assert_eq!(keys, ["HOME", "HTTPS_PROXY", "LANG", "PATH"]);
    }

    #[test]
    fn knows_the_phrases_of_a_missing_sign_in() {
        for text in [
            "You are not signed in.",
            "Sign-in required",
            "please log in",
            "UNAUTHENTICATED",
            "finish onboarding first",
        ] {
            assert!(NOT_SIGNED_IN.is_match(text), "{text}");
        }
        assert!(!NOT_SIGNED_IN.is_match("certificate signed by unknown authority"));
    }
}
