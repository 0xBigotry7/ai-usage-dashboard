//! The files that tell the collector what to read and how.
//!
//! Ported from `collector/private-env.mjs` (`~/.usage-hub/env`),
//! `collector/desktop-preferences.mjs` (`desktop-connections.json`,
//! `sourceConfiguration`), `collector/network-policy.mjs` and
//! `resolvePollIntervalMs` in `collector/shared.mjs`.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::source::{home_dir, home_of, Env, Source};
use crate::text::log_err;

// ---------------------------------------------------------------------------
// Poll interval.

const MAX_TIMER_MS: f64 = 2_147_483_647.0;

/// How often the collector looks at its sources. How often a source is
/// really contacted is up to its refresh clock.
pub fn resolve_poll_interval_ms(raw: Option<&str>) -> i64 {
    let (fallback, minimum) = (60_000.0, 30_000.0);
    let Some(raw) = raw else { return fallback as i64 };
    let trimmed = raw.trim();
    let parsed = if trimmed.is_empty() {
        fallback
    } else {
        trimmed.parse::<f64>().unwrap_or(f64::NAN)
    };
    if !parsed.is_finite() {
        log_err(&format!(
            "Invalid USAGE_HUB_POLL_INTERVAL_MS value \"{raw}\"; falling back to {fallback}ms."
        ));
        return fallback as i64;
    }
    if parsed < minimum {
        log_err(&format!(
            "USAGE_HUB_POLL_INTERVAL_MS={trimmed} is below the minimum; using {minimum}ms."
        ));
        return minimum as i64;
    }
    if parsed > MAX_TIMER_MS {
        log_err(&format!(
            "USAGE_HUB_POLL_INTERVAL_MS={trimmed} exceeds the maximum; using {MAX_TIMER_MS}ms."
        ));
        return MAX_TIMER_MS as i64;
    }
    crate::text::js_round(parsed) as i64
}

// ---------------------------------------------------------------------------
// The private env file.

const MAX_ENV_FILE_BYTES: u64 = 1_048_576;

// The private env file may set only these keys; anything else in it is
// ignored so a stray line cannot change PATH or HOME. The whole list of the
// JavaScript collector, so that a file written for it reads the same here.
const PRIVATE_ENV_KEYS: &[&str] = &[
    "ZAI_API_KEY",
    "ZAI_API_REGION",
    "MINIMAX_CODING_API_KEY",
    "MINIMAX_API_REGION",
    "MINIMAX_BILLING_MODE",
    "VOLCENGINE_ACCESS_KEY_ID",
    "VOLCENGINE_SECRET_ACCESS_KEY",
    "USAGE_HUB_BL_BIN",
    "ALIBABA_BAILIAN_MODE",
    "RELAY_ADAPTER",
    "RELAY_BASE_URL",
    "RELAY_API_KEY",
    "RELAY_USER_ID",
    "RELAY_NAME",
    "USAGE_HUB_MUSE_FILE",
    "DEEPSEEK_API_KEY",
    "GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT",
    "GITHUB_COPILOT_TOKEN",
    "GITHUB_COPILOT_USERNAME",
    "KIMI_CODE_API_KEY",
    "KIMI_CODE_BASE_URL",
    "KIMI_CODE_HOME",
    "OPENAI_ADMIN_KEY",
    "OPENROUTER_API_KEY",
    "OPENCODE_GO_API_KEY",
    "USAGE_HUB_DISABLE_PROVIDERS",
    "USAGE_HUB_PROVIDERS",
    "USAGE_HUB_FLEET_SECRET",
    "USAGE_HUB_LEAGUE_RETAIN",
    "USAGE_HUB_PUSH_TOKEN",
    "USAGE_HUB_PUSH_URL",
    "USAGE_HUB_CLOUD_URL",
    "USAGE_HUB_VIEW_CODE_FILE",
    "USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY",
    "USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY",
    "USAGE_HUB_CODEX_LOG_ESTIMATE",
    "USAGE_HUB_CODEX_DISCOVER_PROFILES",
    "USAGE_HUB_CLAUDE_LOG_ESTIMATE",
    "USAGE_HUB_GROK_LOG_ESTIMATE",
    "USAGE_HUB_MCODE_LOG_ESTIMATE",
    "USAGE_HUB_ANTIGRAVITY_QUOTA_FILE",
    "USAGE_HUB_KIMI_QUOTA_FILE",
    "USAGE_HUB_CLAUDE_QUOTA_FILE",
    "USAGE_HUB_CLAUDE_OAUTH_USAGE",
    "USAGE_HUB_CLAUDE_BIN",
    "USAGE_HUB_CLAUDE_SIGNIN_DIR",
    "USAGE_HUB_CODEX_BIN",
    "USAGE_HUB_GROK_BIN",
    "USAGE_HUB_AGY_BIN",
    "USAGE_HUB_ANTIGRAVITY_PLAN",
    "USAGE_HUB_BRAND_NAME",
    "USAGE_HUB_BRAND_MARK",
    "USAGE_HUB_DB",
];

/// `KEY=value`, with an optional `export` and one pair of quotes.
pub fn parse_env_assignment(raw_line: &str) -> Option<(String, String)> {
    let line = raw_line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let assignment = match line.strip_prefix("export") {
        Some(rest) if rest.starts_with(char::is_whitespace) => rest.trim(),
        _ => line,
    };
    let separator = assignment.find('=').filter(|index| *index > 0)?;
    let key = assignment[..separator].trim();
    if key.is_empty() {
        return None;
    }
    let mut value = assignment[separator + 1..].trim();
    let quoted = |quote: char| value.len() >= 2 && value.starts_with(quote) && value.ends_with(quote);
    if quoted('"') || quoted('\'') {
        value = &value[1..value.len() - 1];
    }
    Some((key.to_string(), value.to_string()))
}

/// `resolveHomePath`: `~` and `~/` are the home folder, the rest is made absolute.
pub fn resolve_home_path(path: &str) -> String {
    if path == "~" {
        return home_dir();
    }
    let resolved = match path.strip_prefix("~/") {
        Some(rest) => Path::new(&home_dir()).join(rest),
        None => std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path)),
    };
    resolved.to_string_lossy().into_owned()
}

/// Reads the private env file over the launch environment. The file is read
/// again on every round; a line removed from it stops applying at once.
pub struct PrivateEnvironment {
    base: Env,
    current: Env,
    read_failure: Option<String>,
}

impl PrivateEnvironment {
    pub fn new(base: Env) -> Self {
        PrivateEnvironment {
            current: base.clone(),
            base,
            read_failure: None,
        }
    }

    fn read_file(&self) -> Result<String, std::io::Error> {
        let path = match self
            .base
            .get("USAGE_HUB_ENV_FILE")
            .map(|path| path.trim())
            .filter(|path| !path.is_empty())
        {
            Some(path) => PathBuf::from(resolve_home_path(path)),
            None => Path::new(&home_dir()).join(".usage-hub").join("env"),
        };
        let info = std::fs::metadata(&path)?;
        let refuse = |reason: &str| Err(std::io::Error::other(reason.to_string()));
        if !info.is_file() {
            return refuse("Private env path is not a regular file");
        }
        if info.len() > MAX_ENV_FILE_BYTES {
            return refuse("Private env file exceeds maximum supported size");
        }
        if info.uid() != nix::unistd::getuid().as_raw() {
            return refuse("Private env file is not owned by the current user");
        }
        Ok(String::from_utf8_lossy(&std::fs::read(&path)?).into_owned())
    }

    pub fn load(&mut self) -> Env {
        let contents = match self.read_file() {
            Ok(contents) => contents,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => {
                // A fault that stays is worth one line, not one a minute.
                let message = error.to_string();
                if self.read_failure.as_deref() != Some(&message) {
                    log_err(&format!("Cannot read private env file: {message}"));
                }
                self.read_failure = Some(message);
                return self.current.clone();
            }
        };
        self.read_failure = None;
        let mut env = self.base.clone();
        for line in contents.split(['\n', '\r']) {
            let Some((key, value)) = parse_env_assignment(line) else {
                continue;
            };
            if !PRIVATE_ENV_KEYS.contains(&key.as_str()) || value.chars().any(char::is_control) {
                continue;
            }
            // No shell reads this file, so nothing else would expand "~" or "~/".
            let value = if value == "~" || value.starts_with("~/") {
                resolve_home_path(&value)
            } else {
                value
            };
            env.insert(key, value);
        }
        self.current = env.clone();
        env
    }
}

// ---------------------------------------------------------------------------
// desktop-connections.json

const SETTINGS_FILE: &str = ".usage-hub/desktop-connections.json";
const MAX_SETTINGS_BYTES: u64 = 2 * 1024 * 1024;

/// What the desktop app saved: which sources are on, and with which values.
#[derive(Clone, Debug, PartialEq)]
pub struct DesktopPreferences {
    pub widget_enabled: bool,
    pub language: Option<String>,
    pub shortcuts: Map<String, Value>,
    pub sources: Map<String, Value>,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        DesktopPreferences {
            widget_enabled: true,
            language: None,
            shortcuts: Map::new(),
            sources: Map::new(),
        }
    }
}

/// Reads the settings. A missing file is the defaults; a broken one is an
/// error whose text is shown to the user, and no source is read until it is
/// mended: a broken file must not silently resume account access.
pub fn read_desktop_preferences() -> Result<DesktopPreferences, String> {
    let path = Path::new(&home_dir()).join(SETTINGS_FILE);
    let read = || -> Result<Option<DesktopPreferences>, String> {
        let info = match std::fs::metadata(&path) {
            Ok(info) => info,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error_code(&error)),
        };
        if !info.is_file() {
            return Err("it is not a regular file".into());
        }
        if info.len() > MAX_SETTINGS_BYTES {
            return Err("the file is too large".into());
        }
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error_code(&error)),
        };
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| "it is not valid JSON".to_string())?;
        if data.get("version").and_then(Value::as_f64) != Some(1.0) {
            return Err("it does not say \"version\": 1".into());
        }
        let object = |name: &str| -> Result<Map<String, Value>, String> {
            match data.get(name) {
                None => Ok(Map::new()),
                Some(Value::Object(map)) => Ok(map.clone()),
                Some(_) => Err(format!("\"{name}\" must be an object")),
            }
        };
        Ok(Some(DesktopPreferences {
            sources: object("sources")?,
            shortcuts: object("shortcuts")?,
            widget_enabled: data.get("widgetEnabled") != Some(&Value::Bool(false)),
            // The language picked in the macOS app; null while it follows the system.
            language: data.get("language").and_then(Value::as_str).map(str::to_string),
        }))
    };
    match read() {
        Ok(found) => Ok(found.unwrap_or_default()),
        // The file is named from the home folder: the message is part of the
        // snapshot, and a full path starts with a login name.
        Err(reason) => Err(format!(
            "Cannot read the connection settings in ~/{SETTINGS_FILE}: {reason}. No source is read until this is fixed."
        )),
    }
}

/// The code Node would report (`EACCES`, `EISDIR`, …).
fn error_code(error: &std::io::Error) -> String {
    error.raw_os_error().map_or_else(
        || error.to_string(),
        |code| format!("{:?}", nix::errno::Errno::from_raw(code)),
    )
}

const MODES: [&str; 3] = ["auto", "on", "off"];
const METHODS: [&str; 4] = ["default", "active", "passive", "hybrid"];

/// How one source is to be read, after the settings file and the environment.
#[derive(Clone, Debug)]
pub struct SourceConfiguration {
    pub mode: String,
    pub method: String,
    pub env: Env,
    /// Changes when a setting that matters to the source does: its refresh
    /// clock starts over then.
    pub revision: String,
    pub problem: Option<String>,
}

// What is wrong with a source's own entry, in words for its card.
fn unknown_setting(record: Option<&Value>) -> Option<String> {
    let record = record?;
    let Some(object) = record.as_object() else {
        return Some(format!(
            "This source entry must be an object in ~/{SETTINGS_FILE}. This source is off until that is corrected."
        ));
    };
    for (name, known) in [("mode", &MODES[..]), ("method", &METHODS[..])] {
        if let Some(value) = object.get(name) {
            if !value.as_str().is_some_and(|value| known.contains(&value)) {
                let (last, rest) = known.split_last()?;
                return Some(format!(
                    "\"{name}\" must be {} or {last} in ~/{SETTINGS_FILE}. This source is off until that is corrected.",
                    rest.join(", ")
                ));
            }
        }
    }
    None
}

pub fn source_configuration(
    source: &dyn Source,
    desktop: Option<&DesktopPreferences>,
    base: &Env,
) -> SourceConfiguration {
    let id = source.identity().id;
    let record = desktop.and_then(|desktop| desktop.sources.get(id));
    // A word this version does not know must never switch a source on or
    // widen what is asked of an account. That source is off and says why.
    let problem = unknown_setting(record);
    let text = |name: &str| record.and_then(|record| record.get(name)).and_then(Value::as_str);
    let mode = if problem.is_some() {
        "off"
    } else {
        text("mode").unwrap_or("auto")
    };
    let method = if problem.is_some() {
        "default"
    } else {
        text("method").unwrap_or("default")
    };
    let mut env = base.clone();
    if mode == "on" {
        for field in source.fields() {
            let value = record
                .and_then(|record| record.get("values"))
                .and_then(|values| values.get(field.key));
            if field.kind == "toggle" {
                env.insert(
                    field.key.into(),
                    if value.and_then(Value::as_str) == Some("1") {
                        "1"
                    } else {
                        "0"
                    }
                    .into(),
                );
            } else if let Some(value) = value
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                env.insert(field.key.into(), value.into());
            }
        }
    }
    // Hash only credential/configuration inputs. Never place these values in
    // the public snapshot.
    let capacity = format!("USAGE_HUB_{}_WEEKLY_TOKEN_CAPACITY", id.to_uppercase());
    let mut inputs = vec![json!(mode), json!(method)];
    inputs.extend(source.fields().iter().map(|field| json!(env.get(field.key))));
    inputs.push(json!(env.get(&capacity)));
    inputs.extend(source.extra_revision_keys().iter().map(|key| json!(env.get(*key))));
    let revision = Sha256::digest(Value::Array(inputs).to_string().as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    SourceConfiguration {
        mode: mode.into(),
        method: method.into(),
        env,
        revision,
        problem,
    }
}

// ---------------------------------------------------------------------------
// network-policy.json

/// What the collector may reach: public feeds, the vendors, the cloud.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NetworkPolicy {
    pub feeds: bool,
    pub vendors: bool,
    pub cloud: bool,
}

const OFFLINE: NetworkPolicy = NetworkPolicy {
    feeds: false,
    vendors: false,
    cloud: false,
};
const STANDALONE: NetworkPolicy = NetworkPolicy {
    feeds: true,
    vendors: true,
    cloud: true,
};

pub struct PolicyReader {
    path: PathBuf,
    managed: AtomicBool,
}

impl PolicyReader {
    pub fn new(env: &Env) -> Self {
        PolicyReader {
            path: Path::new(&home_of(env)).join(".usage-hub").join("network-policy.json"),
            managed: AtomicBool::new(env.get("USAGE_HUB_DESKTOP").is_some_and(|value| value == "1")),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Read before every dispatch: a changed consent applies at once.
    pub fn read(&self) -> NetworkPolicy {
        let info = match std::fs::metadata(&self.path) {
            Ok(info) => info,
            // Keep explicit settings on CLI-only installations. A missing file
            // after a managed launch never silently restores network permissions.
            Err(error) => {
                let missing = error.kind() == std::io::ErrorKind::NotFound;
                return if missing && !self.managed.load(Ordering::Relaxed) {
                    STANDALONE
                } else {
                    OFFLINE
                };
            }
        };
        self.managed.store(true, Ordering::Relaxed);
        if !info.is_file() || info.len() > 4096 {
            return OFFLINE;
        }
        let Some(data) = std::fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        else {
            return OFFLINE;
        };
        let mode = data.get("mode").and_then(Value::as_str).unwrap_or("");
        if data.get("version").and_then(Value::as_f64) != Some(1.0) || !["localAndFeeds", "cloudSync"].contains(&mode) {
            return OFFLINE;
        }
        NetworkPolicy {
            feeds: true,
            cloud: mode == "cloudSync",
            vendors: data.get("vendors") == Some(&Value::Bool(true)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::antigravity::Antigravity;

    #[test]
    fn reads_env_assignments() {
        assert_eq!(
            parse_env_assignment("export A = \"b c\" "),
            Some(("A".into(), "b c".into()))
        );
        assert_eq!(parse_env_assignment("A='b'"), Some(("A".into(), "b".into())));
        assert_eq!(parse_env_assignment("A=b=c"), Some(("A".into(), "b=c".into())));
        assert_eq!(parse_env_assignment("# A=b"), None);
        assert_eq!(parse_env_assignment("=b"), None);
        assert_eq!(parse_env_assignment("exportA=b"), Some(("exportA".into(), "b".into())));
    }

    #[test]
    fn bounds_the_poll_interval() {
        assert_eq!(resolve_poll_interval_ms(None), 60_000);
        assert_eq!(resolve_poll_interval_ms(Some("600000")), 600_000);
        assert_eq!(resolve_poll_interval_ms(Some("5")), 30_000);
        assert_eq!(resolve_poll_interval_ms(Some("abc")), 60_000);
        assert_eq!(resolve_poll_interval_ms(Some("9999999999999")), 2_147_483_647);
    }

    #[test]
    fn a_source_entry_layers_its_values_only_when_on() {
        let base: Env = [("USAGE_HUB_AGY_BIN".to_string(), "/from/env".to_string())].into();
        let prefs = |entry: Value| DesktopPreferences {
            sources: json!({ "antigravity": entry }).as_object().cloned().unwrap_or_default(),
            ..DesktopPreferences::default()
        };
        let on = prefs(json!({ "mode": "on", "method": "passive", "values": { "USAGE_HUB_AGY_BIN": " /from/app " } }));
        let configured = source_configuration(&Antigravity, Some(&on), &base);
        assert_eq!(
            (configured.mode.as_str(), configured.method.as_str()),
            ("on", "passive")
        );
        assert_eq!(configured.env["USAGE_HUB_AGY_BIN"], "/from/app");

        let auto = prefs(json!({ "values": { "USAGE_HUB_AGY_BIN": "/from/app" } }));
        let automatic = source_configuration(&Antigravity, Some(&auto), &base);
        assert_eq!(automatic.env["USAGE_HUB_AGY_BIN"], "/from/env");
        assert_ne!(automatic.revision, configured.revision);

        let wrong = source_configuration(&Antigravity, Some(&prefs(json!({ "mode": "always" }))), &base);
        assert_eq!(wrong.mode, "off");
        assert_eq!(
            wrong.problem.as_deref(),
            Some("\"mode\" must be auto, on or off in ~/.usage-hub/desktop-connections.json. This source is off until that is corrected.")
        );
        assert_eq!(source_configuration(&Antigravity, None, &base).mode, "auto");
    }
}
