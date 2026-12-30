//! What a source is to the core: the adapter interface of
//! `collector/providers/index.mjs`, as a trait.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;

use crate::model::{Card, Identity, TokenUsage, Window};

/// The collector's environment: the launch environment with the private env
/// file and, per source, the desktop settings layered over it.
pub type Env = HashMap<String, String>;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// `env.KEY?.trim()`, with an empty value as none.
pub fn env_value<'a>(env: &'a Env, key: &str) -> Option<&'a str> {
    env.get(key).map(|value| value.trim()).filter(|value| !value.is_empty())
}

/// `env.HOME || homedir()`.
pub fn home_of(env: &Env) -> String {
    env.get("HOME")
        .filter(|home| !home.is_empty())
        .cloned()
        .unwrap_or_else(home_dir)
}

/// `os.homedir()`: the collector's own HOME.
pub fn home_dir() -> String {
    std::env::var("HOME")
        .ok()
        .filter(|home| !home.is_empty())
        .unwrap_or_else(|| "/".to_string())
}

/// `os.hostname()`.
pub fn hostname() -> String {
    nix::unistd::gethostname()
        .ok()
        .and_then(|name| name.into_string().ok())
        .unwrap_or_else(|| "localhost".to_string())
}

/// A field of a source in `collector/desktop-sources.json`.
#[derive(Clone, Copy, Debug)]
pub struct Field {
    pub key: &'static str,
    /// `executable`, `file`, `directory`, `snapshot`, `secret`, `toggle`.
    pub kind: &'static str,
}

/// One data source. `collect` is the account query, the only method that may
/// contact a vendor; it goes through the refresh clock and must answer with a
/// card, never fail. The other readers only look at local files.
pub trait Source: Send + Sync + 'static {
    fn identity(&self) -> Identity;

    /// The settings the desktop app may set for this source.
    fn fields(&self) -> &'static [Field];

    /// Further keys that change what the source answers: a change resets its
    /// refresh clock.
    fn extra_revision_keys(&self) -> &'static [&'static str] {
        &[]
    }

    /// Whether the source is there to read without being named in a list.
    /// File discovery only: nothing is run, no credential is opened.
    fn configured(&self, env: &Env) -> bool;

    /// Whether an account query is possible with these settings.
    fn can_query(&self, env: &Env) -> bool;

    /// The account query.
    fn collect<'a>(&'a self, env: &'a Env) -> BoxFuture<'a, Card>;

    /// A reading that is already on this computer, or none.
    fn local_reading<'a>(&'a self, env: &'a Env, now: i64) -> BoxFuture<'a, Option<Card>>;

    /// Token counts from local logs, for a reading that came without them.
    fn passive_logs<'a>(&'a self, env: &'a Env, windows: &'a [Window], now: i64) -> BoxFuture<'a, Vec<TokenUsage>>;

    /// Whether a local reading may be replaced by a query two minutes before
    /// it would be shown as stale.
    fn can_refresh_early(&self, env: &Env) -> bool;
}
