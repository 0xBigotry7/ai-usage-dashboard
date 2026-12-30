//! Rounds: which sources are read, when a round is published, and what a
//! client is shown in between.
//!
//! Ported from `refresh`, `publish` and `displaySnapshot` in
//! `collector/server.mjs` and `collectLocalProviders` in
//! `collector/providers/index.mjs`, for the sources this build has.
//!
//! Not ported: extra accounts, cloud and fleet cards, cost and burn rate
//! (sent as neutral values), billing cycles, sleep/wake.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::watch;

use crate::gauge::with_gauges;
use crate::history::HistoryStore;
use crate::method::collect_by_method;
use crate::model::{Card, State};
use crate::refresh::{Coordinator, Timing};
use crate::settings::{
    read_desktop_preferences, source_configuration, DesktopPreferences, PolicyReader, PrivateEnvironment,
};
use crate::source::{env_value, hostname, Env, Source};
use crate::text::{iso, log_err, log_out, now_ms, utf16_prefix};

pub const HUB_VERSION: &str = env!("CARGO_PKG_VERSION");

// How long a round waits for its sources before it is published. A source
// that has not answered by then keeps the reading it had and is shown as soon
// as it does answer: a vendor that hangs holds back nobody else.
const ROUND_WAIT: Duration = Duration::from_millis(3_000);

/// Every source id of the JavaScript collector, so that a list written for
/// it is not reported as misspelt here.
const KNOWN_SOURCE_IDS: [&str; 22] = [
    "codex",
    "muse",
    "claude",
    "claude-fable",
    "kimi",
    "openai-api",
    "openrouter",
    "deepseek",
    "opencode-go",
    "github-copilot",
    "grok",
    "antigravity",
    "zai",
    "minimax",
    "volcengine",
    "alibaba",
    "relay",
    "opencode-local",
    "gemini-cli",
    "qwen-code",
    "command-code",
    "mcode",
];

pub struct Config {
    pub host: String,
    pub port: u16,
    pub poll_interval_ms: i64,
    pub started_at: String,
    pub allowed_origins: HashSet<String>,
}

/// One source's refresh clock with the settings it was made for. New
/// settings replace it, so a corrected path is tried at once instead of
/// waiting out the old one's back-off.
struct Clock {
    revision: String,
    home: Option<String>,
    coordinator: Arc<Coordinator>,
    last_query: Mutex<Option<Card>>,
}

struct Latest {
    /// Whether a round has been published: the snapshot has all its parts then.
    published: bool,
    generated_at: Option<String>,
    state: &'static str,
    message: Option<String>,
    providers: Vec<Card>,
    shortcuts: (bool, bool),
    branding: (String, Option<String>),
}

struct Shared {
    latest: Latest,
    /// What the newest round read from the settings; none while they cannot be read.
    desktop: Option<DesktopPreferences>,
    first_round: bool,
    collection_round: u64,
    clocks: HashMap<&'static str, Arc<Clock>>,
    /// What each source answered last, in the order of the newest round.
    shown: HashMap<&'static str, Vec<Card>>,
    order: Vec<&'static str>,
    last_seen: HashMap<String, String>,
    reported_lists: HashSet<String>,
    history_failure: Option<String>,
}

pub struct App {
    pub config: Config,
    pub sources: Vec<Arc<dyn Source>>,
    pub policy: PolicyReader,
    pub history: Mutex<HistoryStore>,
    private_env: Mutex<PrivateEnvironment>,
    state: Mutex<Shared>,
    /// The round under way: whether it was forced, and when it ends.
    round: Mutex<Option<(bool, watch::Receiver<bool>)>>,
    timing: Timing,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `USAGE_HUB_PROVIDERS` and `USAGE_HUB_DISABLE_PROVIDERS`: ids split on
/// commas, semicolons and spaces. A misspelt list is reported once.
fn parse_source_list(env: &Env, variable: &str, reported: &mut HashSet<String>) -> Option<HashSet<String>> {
    let value = env.get(variable)?;
    let ids: Vec<String> = value
        .split(|character: char| character == ',' || character == ';' || character.is_whitespace())
        .filter(|entry| !entry.is_empty())
        .map(str::to_lowercase)
        .collect();
    if ids.is_empty() {
        return None;
    }
    let unknown: Vec<String> = ids
        .iter()
        .filter(|id| !KNOWN_SOURCE_IDS.contains(&id.as_str()))
        .map(|id| format!("\"{id}\""))
        .collect();
    let key = format!("{variable}={value}");
    if !unknown.is_empty() && !reported.contains(&key) && reported.len() < 50 {
        reported.insert(key);
        log_err(&format!(
            "{variable} names no source called {}. The ids are: {}.",
            unknown.join(" or "),
            KNOWN_SOURCE_IDS.join(", ")
        ));
    }
    Some(ids.into_iter().collect())
}

// In place of a reading, for a source whose entry in the settings file cannot
// be followed. It is not read, and the card is where the user will look.
fn settings_problem(source: &dyn Source, problem: &str) -> Card {
    let identity = source.identity();
    let mut card = Card::base(&identity, State::NeedsConfiguration, "Connection settings", None);
    card.short_name = identity.id.chars().take(2).collect::<String>().to_uppercase();
    card.accent = "#888888".to_string();
    card.message = Some(problem.to_string());
    card.token_usage = Some(None);
    card.token_estimates = Some(Vec::new());
    card
}

/// `branding`: the name and mark this installation shows.
fn brand_text(value: Option<&String>, limit: usize) -> Option<String> {
    let cleaned: String = value?
        .chars()
        .filter(|character| {
            !character.is_control()
                && !matches!(character, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .collect();
    let bounded = utf16_prefix(cleaned.trim(), limit);
    (!bounded.is_empty()).then(|| bounded.to_string())
}

fn source_mode<'a>(desktop: &'a DesktopPreferences, id: &str) -> Option<&'a str> {
    desktop.sources.get(id)?.get("mode")?.as_str()
}

enum Run {
    /// A card that needs no reading: the settings entry cannot be followed.
    Fixed(Vec<Card>),
    Collect {
        source: Arc<dyn Source>,
        method: String,
        env: Env,
        clock: Arc<Clock>,
        implicit: bool,
    },
}

impl App {
    pub fn new(config: Config, sources: Vec<Arc<dyn Source>>, base_env: Env, history: HistoryStore) -> Arc<App> {
        let policy = PolicyReader::new(&base_env);
        Arc::new(App {
            config,
            sources,
            policy,
            history: Mutex::new(history),
            private_env: Mutex::new(PrivateEnvironment::new(base_env)),
            state: Mutex::new(Shared {
                latest: Latest {
                    published: false,
                    generated_at: None,
                    state: "starting",
                    message: None,
                    providers: Vec::new(),
                    shortcuts: (false, false),
                    branding: ("BurnRings".to_string(), None),
                },
                desktop: None,
                first_round: true,
                collection_round: 0,
                clocks: HashMap::new(),
                shown: HashMap::new(),
                order: Vec::new(),
                last_seen: HashMap::new(),
                reported_lists: HashSet::new(),
                history_failure: None,
            }),
            round: Mutex::new(None),
            timing: Timing::default(),
        })
    }

    /// The environment as the last load of the private env file left it.
    pub fn environment(&self) -> Env {
        locked(&self.private_env).load()
    }

    fn shown_cards(state: &Shared) -> Vec<Card> {
        state
            .order
            .iter()
            .filter_map(|id| state.shown.get(id))
            .flatten()
            .cloned()
            .collect()
    }

    /// The cards a client may see: none of a source that is switched off.
    fn current_cards(cards: Vec<Card>, desktop: &DesktopPreferences) -> Vec<Card> {
        let mut seen = HashSet::new();
        cards
            .into_iter()
            .filter(|card| !card.id.is_empty() && source_mode(desktop, &card.id) != Some("off"))
            .filter(|card| seen.insert(card.id.clone()))
            .collect()
    }

    fn publish(&self, state: &mut Shared, env: &Env) {
        // A source that lands while the settings cannot be read is not shown.
        let Some(desktop) = state.desktop.clone() else { return };
        let collected = Self::current_cards(Self::shown_cards(state), &desktop);
        let generated_at = now_ms();
        match locked(&self.history).save(&collected, generated_at) {
            Ok(()) => state.history_failure = None,
            Err(error) => {
                // A database that stays broken is reported once, not on every cycle.
                let reason = error.to_string();
                if state.history_failure.as_deref() != Some(&reason) {
                    log_err(&format!("Failed to write history: {reason}"));
                }
                state.history_failure = Some(reason);
            }
        }
        let providers = with_gauges(collected);
        let shortcut = |name: &str| desktop.shortcuts.get(name) == Some(&Value::Bool(true));
        state.latest = Latest {
            published: true,
            generated_at: Some(iso(generated_at)),
            state: if providers.iter().any(|card| card.state == State::Ready) {
                "online"
            } else {
                "attention"
            },
            message: None,
            shortcuts: (shortcut("gemini"), shortcut("muse")),
            branding: (
                brand_text(env.get("USAGE_HUB_BRAND_NAME"), 40).unwrap_or_else(|| "BurnRings".to_string()),
                brand_text(env.get("USAGE_HUB_BRAND_MARK"), 16),
            ),
            providers,
        };
    }

    // What each source looked like on the previous cycle. A change is written
    // to the collector log, one line per change, so an outage can be traced to
    // the moment it began and the reason the source gave.
    fn log_transitions(state: &mut Shared) {
        let providers = Self::shown_cards(state);
        let mut present = HashSet::new();
        for card in &providers {
            present.insert(card.id.clone());
            let reading = if card.state == State::Ready && !card.windows.is_empty() {
                "reading"
            } else {
                "no reading"
            };
            let signature = format!("{}|{reading}|{}", card.state.as_str(), card.source);
            if state.last_seen.get(&card.id) == Some(&signature) {
                continue;
            }
            let first = !state.last_seen.contains_key(&card.id);
            state.last_seen.insert(card.id.clone(), signature);
            let why = card
                .message
                .as_deref()
                .filter(|_| reading == "no reading")
                .filter(|message| !message.is_empty());
            log_out(&format!(
                "[source] {} {}: {} {}, {reading}, via {}{}",
                iso(now_ms()),
                card.id,
                if first { "started as" } else { "now" },
                card.state.as_str(),
                card.source,
                why.map(|why| format!(" ({why})")).unwrap_or_default()
            ));
        }
        state.last_seen.retain(|id, _| present.contains(id));
    }

    /// Reads every enabled source. Resolves once each has answered; a card
    /// that lands after its round was published is published as it lands.
    async fn collect_local(
        self: &Arc<Self>,
        env: Env,
        desktop: DesktopPreferences,
        passive_only: bool,
        force: bool,
        published: Arc<AtomicBool>,
    ) {
        let now = now_ms();
        let (round, runs) = {
            let mut guard = locked(&self.state);
            let state = &mut *guard;
            state.collection_round += 1;
            let disabled = parse_source_list(&env, "USAGE_HUB_DISABLE_PROVIDERS", &mut state.reported_lists);
            let selected = parse_source_list(&env, "USAGE_HUB_PROVIDERS", &mut state.reported_lists);
            let mut runs: Vec<(&'static str, Run)> = Vec::new();
            for source in &self.sources {
                let id = source.identity().id;
                if disabled.as_ref().is_some_and(|disabled| disabled.contains(id)) {
                    continue;
                }
                let automatic = match &selected {
                    Some(selected) => selected.contains(id),
                    None => source.configured(&env),
                };
                let settings = source_configuration(source.as_ref(), Some(&desktop), &env);
                if let Some(problem) = &settings.problem {
                    state.clocks.remove(id);
                    runs.push((id, Run::Fixed(vec![settings_problem(source.as_ref(), problem)])));
                } else if settings.mode != "off" && (settings.mode == "on" || automatic) {
                    // A conversations folder is enough to keep checking, but only
                    // an explicitly selected source needs a setup card.
                    let quota_file = format!("USAGE_HUB_{}_QUOTA_FILE", id.to_uppercase());
                    let implicit = settings.mode == "auto"
                        && settings.method == "default"
                        && selected.is_none()
                        && env_value(&settings.env, &quota_file).is_none();
                    let method = if passive_only {
                        "passive".to_string()
                    } else {
                        settings.method.clone()
                    };
                    let revision = format!("{}:{method}", settings.revision);
                    let home = settings.env.get("HOME").cloned();
                    let clock = match state.clocks.get(id) {
                        Some(clock) if clock.revision == revision && clock.home == home => Arc::clone(clock),
                        _ => {
                            let clock = Arc::new(Clock {
                                revision,
                                home,
                                coordinator: Coordinator::new(self.timing.clone()),
                                last_query: Mutex::new(None),
                            });
                            state.clocks.insert(id, Arc::clone(&clock));
                            // Read with other settings, perhaps from another account.
                            state.shown.remove(id);
                            clock
                        }
                    };
                    runs.push((
                        id,
                        Run::Collect {
                            source: Arc::clone(source),
                            method,
                            env: settings.env,
                            clock,
                            implicit,
                        },
                    ));
                }
            }
            let ids: Vec<&'static str> = runs.iter().map(|(id, _)| *id).collect();
            state.clocks.retain(|id, _| ids.contains(id));
            state.shown.retain(|id, _| ids.contains(id));
            state.order = ids;
            (state.collection_round, runs)
        };

        let mut tasks = tokio::task::JoinSet::new();
        for (id, run) in runs {
            let app = Arc::clone(self);
            let published = Arc::clone(&published);
            let round_env = env.clone();
            tasks.spawn(async move {
                let (cards, clock, implicit) = match run {
                    Run::Fixed(cards) => (cards, None, false),
                    Run::Collect {
                        source,
                        method,
                        env,
                        clock,
                        implicit,
                    } => {
                        let active = || async {
                            // The user may have switched the source off or replaced
                            // its settings while a local file was being read. Never
                            // start the old query then.
                            {
                                let state = locked(&app.state);
                                let current = state.clocks.get(id).is_some_and(|known| Arc::ptr_eq(known, &clock));
                                if state.collection_round != round || !current {
                                    return Vec::new();
                                }
                            }
                            vec![clock.coordinator.collect(Arc::clone(&source), env.clone(), force).await]
                        };
                        let cards =
                            collect_by_method(source.as_ref(), &method, &env, active, now, &clock.last_query).await;
                        (cards, Some(clock), implicit)
                    }
                };
                let mut state = locked(&app.state);
                // The settings changed while this was on its way: it answers the old ones.
                let unchanged = match (&clock, state.clocks.get(id)) {
                    (Some(mine), Some(now)) => Arc::ptr_eq(mine, now),
                    (None, None) => true,
                    _ => false,
                };
                if !unchanged {
                    return;
                }
                let cards = if implicit {
                    cards.into_iter().filter(|card| !card.empty_local_reading).collect()
                } else {
                    cards
                };
                state.shown.insert(id, cards);
                if published.load(Ordering::SeqCst) {
                    app.publish(&mut state, &round_env);
                }
            });
        }
        while tasks.join_next().await.is_some() {}
        Self::log_transitions(&mut locked(&self.state));
    }

    async fn run_round(self: &Arc<Self>, force: bool) {
        let env = locked(&self.private_env).load();
        let desktop = match read_desktop_preferences() {
            Ok(desktop) => desktop,
            Err(message) => {
                // Nothing is read without the settings. The cards stay as they
                // were, and the snapshot says what has happened: every client
                // reads it, and none reads the log.
                let mut state = locked(&self.state);
                state.desktop = None;
                if state.latest.message.as_deref() != Some(&message) {
                    log_err(&message);
                }
                state.latest.generated_at = Some(iso(now_ms()));
                state.latest.state = "error";
                state.latest.message = Some(message);
                return;
            }
        };
        let was_first = {
            let mut state = locked(&self.state);
            state.desktop = Some(desktop.clone());
            state.first_round
        };
        let published = Arc::new(AtomicBool::new(false));
        let passive_only = !self.policy.read().vendors;
        let app = Arc::clone(self);
        let (flag, round_env) = (Arc::clone(&published), env.clone());
        let mut collection = tokio::spawn(async move {
            app.collect_local(round_env, desktop, passive_only, force, flag).await;
            // The three-second publication deadline does not end the first scan.
            if was_first {
                locked(&app.state).first_round = false;
            }
        });
        let complete = match tokio::time::timeout(ROUND_WAIT, &mut collection).await {
            Ok(Ok(())) => true,
            Ok(Err(error)) => {
                log_err(&format!("Local collection failed: {error}"));
                false
            }
            Err(_) => false,
        };
        let mut state = locked(&self.state);
        // With nothing read yet, a first round is still starting, not empty.
        if complete || !Self::shown_cards(&state).is_empty() {
            self.publish(&mut state, &env);
        }
        published.store(true, Ordering::SeqCst);
    }

    /// A round. One runs at a time: a second call joins it, except that a
    /// forced call made during an unforced round runs its own afterwards.
    pub async fn refresh(self: &Arc<Self>, force: bool) {
        loop {
            let (was_forced, mut done) = {
                let mut slot = locked(&self.round);
                match slot.as_ref() {
                    Some((forced, done)) => (*forced, done.clone()),
                    None => {
                        let (finished, done) = watch::channel(false);
                        *slot = Some((force, done.clone()));
                        let app = Arc::clone(self);
                        // Its own task: the round goes on when the client that
                        // asked for it hangs up.
                        tokio::spawn(async move {
                            app.run_round(force).await;
                            *locked(&app.round) = None;
                            let _ = finished.send(true);
                        });
                        (force, done)
                    }
                }
            };
            while !*done.borrow_and_update() {
                if done.changed().await.is_err() {
                    // The round ended without saying so: it panicked.
                    *locked(&self.round) = None;
                    break;
                }
            }
            if !force || was_forced {
                return;
            }
        }
    }

    pub fn health(&self) -> Value {
        let state = locked(&self.state);
        let mut answer = json!({
            "ok": true,
            "version": HUB_VERSION,
            "host": hostname(),
            "generatedAt": state.latest.generated_at,
            "state": state.latest.state,
        });
        if let Some(message) = state.latest.message.as_deref().filter(|message| !message.is_empty()) {
            answer["message"] = json!(message);
        }
        answer
    }

    /// The snapshot and its cards as a client is shown them. `prefs` are the
    /// settings to show them by: the last round's when none are given.
    fn display(&self, prefs: Option<&DesktopPreferences>, use_round_settings: bool) -> (Value, Vec<Card>) {
        let state = locked(&self.state);
        let prefs = if use_round_settings {
            state.desktop.as_ref()
        } else {
            prefs
        };
        let latest = &state.latest;
        let mut providers = latest.providers.clone();
        let mut collector = json!({
            "host": hostname(),
            "version": HUB_VERSION,
            "state": latest.state,
            "startedAt": self.config.started_at,
            "pollIntervalMs": self.config.poll_interval_ms,
        });
        if latest.published {
            collector["historyDays"] = json!(locked(&self.history).retention_days);
        }
        if let Some(message) = &latest.message {
            collector["message"] = json!(message);
        }
        if let Some(prefs) = prefs.filter(|_| state.first_round) {
            collector["initializing"] = json!(true);
            // Keep a completed source visible before the first publish, even
            // when another is still waiting. Projected only into this answer:
            // no history is written for it.
            if latest.generated_at.is_none() {
                let mut preview = with_gauges(Self::current_cards(Self::shown_cards(&state), prefs));
                preview.append(&mut providers);
                providers = preview;
            }
        }
        let mut snapshot = serde_json::Map::new();
        if latest.published {
            snapshot.insert(
                "desktopShortcuts".into(),
                json!({ "gemini": latest.shortcuts.0, "muse": latest.shortcuts.1 }),
            );
        }
        snapshot.insert("generatedAt".into(), json!(latest.generated_at));
        if latest.published {
            snapshot.insert(
                "branding".into(),
                json!({ "name": latest.branding.0, "mark": latest.branding.1 }),
            );
        }
        snapshot.insert("collector".into(), collector);
        snapshot.insert("providers".into(), json!(providers));
        if latest.published {
            // Stubs: cost and burn rate are not part of this build.
            snapshot.insert(
                "costSummary".into(),
                json!({
                    "todayUsd": 0, "weeklyUsd": 0, "todayNetCacheSavingsUsd": 0, "weeklyNetCacheSavingsUsd": 0,
                    "todayCacheHitRate": null, "weeklyCacheHitRate": null,
                }),
            );
            snapshot.insert(
                "burnRate".into(),
                json!({ "tokensPerMinute": null, "outputTokensPerSecond": null, "idle": true, "basis": "none" }),
            );
        }
        (Value::Object(snapshot), providers)
    }

    /// `/api/usage`.
    pub fn usage(&self) -> Value {
        self.display(None, true).0
    }

    /// The cards for the widget, by settings read for this request.
    pub fn cards_for(&self, prefs: &DesktopPreferences) -> Vec<Card> {
        self.display(Some(prefs), false)
            .1
            .into_iter()
            .filter(|card| source_mode(prefs, &card.id) != Some("off"))
            .collect()
    }

    /// `/api/sources`: what the desktop app's Sources page shows. Paths are
    /// shown back to the app; nothing is run to ask a tool for its version.
    pub fn describe_sources(&self, desktop: &DesktopPreferences) -> Value {
        let env = self.environment();
        let sources: Vec<Value> = self
            .sources
            .iter()
            .map(|source| {
                let id = source.identity().id;
                let settings = source_configuration(source.as_ref(), Some(desktop), &env);
                let own = desktop.sources.get(id).filter(|_| settings.mode == "on").and_then(|record| record.get("values"));
                let fields: Vec<Value> = source
                    .fields()
                    .iter()
                    .map(|field| {
                        let value = settings.env.get(field.key).map(|value| value.trim()).unwrap_or("");
                        let from_app = own
                            .and_then(|own| own.get(field.key))
                            .and_then(Value::as_str)
                            .is_some_and(|text| !text.trim().is_empty());
                        let mut entry = json!({
                            "key": field.key,
                            "set": if field.kind == "toggle" { value == "1" } else { !value.is_empty() },
                            "from": if value.is_empty() { Value::Null } else { json!(if from_app { "app" } else { "env" }) },
                        });
                        if ["executable", "directory", "file", "snapshot"].contains(&field.kind) && !value.is_empty() {
                            entry["value"] = json!(value);
                        }
                        entry
                    })
                    .collect();
                let mut entry = json!({ "id": id, "mode": settings.mode, "fields": fields, "version": null });
                if let Some(problem) = settings.problem {
                    entry["problem"] = json!(problem);
                }
                entry
            })
            .collect();
        json!({ "version": HUB_VERSION, "sources": sources })
    }
}
