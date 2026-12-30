//! The normalised card every source answers with (`lib/usage-types.ts`).

use serde::{Serialize, Serializer};

/// JavaScript prints a whole number without a fraction (`25`, not `25.0`).
fn js_number<S: Serializer>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
    match value {
        Some(number) if number.fract() == 0.0 && number.abs() < 9.0e15 => serializer.serialize_i64(*number as i64),
        Some(number) => serializer.serialize_f64(*number),
        None => serializer.serialize_none(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Ready,
    NeedsConfiguration,
    AuthError,
    Error,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Ready => "ready",
            State::NeedsConfiguration => "needs_configuration",
            State::AuthError => "auth_error",
            State::Error => "error",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub id: String,
    pub label: String,
    pub duration_seconds: i64,
    pub resets_at: Option<String>,
    #[serde(serialize_with = "js_number")]
    pub used_percent: Option<f64>,
    pub used: Option<f64>,
    pub limit: Option<f64>,
    pub remaining: Option<f64>,
    pub group: String,
    pub group_brand: Option<String>,
    pub group_rank: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub id: String,
    pub label: String,
    pub estimated_tokens: u64,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
    pub counted_in_total: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub basis: &'static str,
    pub period_id: &'static str,
    pub scope: &'static str,
    pub estimated: bool,
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
    pub period_seconds: i64,
    pub period_start_at: String,
    pub session_count: u64,
    pub models: Vec<ModelUsage>,
    pub assumption: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage_note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ring {
    pub id: String,
    pub source: String,
    pub window_id: String,
    pub scope: Option<String>,
    pub caption: String,
    pub tag: String,
    pub long: String,
    pub duration_seconds: Option<i64>,
    #[serde(serialize_with = "js_number")]
    pub used_percent: Option<f64>,
    pub resets_at: Option<String>,
    pub reset_date: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Pool {
    pub id: String,
    pub name: Option<String>,
    pub brand: Option<String>,
    pub rings: Vec<Ring>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gauge {
    pub pools: Vec<Pool>,
    pub views: Vec<&'static str>,
    pub default_view: &'static str,
}

/// One source's card. A key the JavaScript card leaves out is an outer
/// `None` here; a key it sends as `null` is `Some(None)`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub name: String,
    pub short_name: String,
    pub accent: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub state: State,
    pub plan: Option<String>,
    pub updated_at: Option<String>,
    pub windows: Vec<Window>,
    /// Always `null` for this source: it has no prepaid balance.
    pub balance: Option<()>,
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_usage: Option<Option<TokenUsage>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_estimates: Option<Vec<TokenUsage>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gauge: Option<Gauge>,
    /// A detected tool with nothing to show: hidden for an automatic source.
    #[serde(skip)]
    pub empty_local_reading: bool,
}

impl Card {
    /// A card with the fields every kind shares; the rest is `None`.
    pub fn base(identity: &Identity, state: State, source: &str, updated_at: Option<String>) -> Card {
        Card {
            id: identity.id.to_string(),
            name: identity.name.to_string(),
            short_name: identity.short_name.to_string(),
            accent: identity.accent.to_string(),
            source: source.to_string(),
            source_kind: None,
            host: None,
            state,
            plan: None,
            updated_at,
            windows: Vec::new(),
            balance: None,
            message: None,
            token_usage: None,
            token_estimates: None,
            retryable: None,
            gauge: None,
            empty_local_reading: false,
        }
    }

    pub fn is_transient_error(&self) -> bool {
        self.state == State::Error && self.retryable != Some(false)
    }
}

/// How a source names itself on its cards.
#[derive(Clone, Copy, Debug)]
pub struct Identity {
    pub id: &'static str,
    pub name: &'static str,
    pub short_name: &'static str,
    pub accent: &'static str,
}
