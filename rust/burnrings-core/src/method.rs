//! Which reading a source is shown with: the one already on this computer,
//! or a new one from its account.
//!
//! Ported from `collectByMethod` in `collector/collection-method.mjs`.
//!
//!   passive: local reading only. Nothing is executed.
//!   hybrid:  local reading first; the account query only when the local
//!            reading is missing or older than its freshness window.
//!   active:  account query only.
//!
//! Only the active path goes through the refresh clock.

use std::future::Future;
use std::sync::Mutex;

use crate::model::{Card, State};
use crate::source::{Env, Source};
use crate::text::{iso, js_date_parse};
use crate::tokens;

const FRESH_FOR_MS: i64 = 10 * 60_000;
// Allow two one-minute ticks before the ten-minute stale indicator.
const REFRESH_EARLY_AT_MS: i64 = 8 * 60_000;

/// The windows whose reset has not passed.
fn live_windows(card: &Card, now: i64) -> Vec<crate::model::Window> {
    card.windows
        .iter()
        .filter(|window| {
            window.used_percent.is_some_and(f64::is_finite)
                && window
                    .resets_at
                    .as_deref()
                    .is_none_or(|resets| js_date_parse(resets).is_some_and(|at| at > now))
        })
        .cloned()
        .collect()
}

fn read_at(card: &Card) -> Option<i64> {
    card.updated_at.as_deref().and_then(js_date_parse)
}

/// Token counts are independent of the quota: a local reading gets the
/// counts from the logs, and logs alone make a card in passive mode.
async fn with_passive_logs(source: &dyn Source, reading: Option<Card>, env: &Env, now: i64) -> Option<Card> {
    let windows = reading.as_ref().map(|card| card.windows.clone()).unwrap_or_default();
    let logs = source.passive_logs(env, &windows, now).await;
    if logs.is_empty() {
        return reading;
    }
    let identity = source.identity();
    let mut card = reading.unwrap_or_else(|| {
        let mut card = Card::base(
            &identity,
            State::Ready,
            &format!("Local {} session logs", identity.name),
            Some(iso(now)),
        );
        card.source_kind = Some("session_logs");
        card
    });
    card.token_usage = Some(tokens::preferred(&logs));
    let mut estimates = logs;
    estimates.extend(card.token_estimates.take().unwrap_or_default());
    card.token_estimates = Some(estimates);
    Some(card)
}

/// `active` is the account query through the refresh clock; it is only
/// called when the method allows one. `last_query` keeps the newest answer
/// of that query between rounds.
pub async fn collect_by_method<F, Fut>(
    source: &dyn Source,
    method: &str,
    env: &Env,
    active: F,
    now: i64,
    last_query: &Mutex<Option<Card>>,
) -> Vec<Card>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Vec<Card>>,
{
    let method = match method {
        "default" if source.can_query(env) => "hybrid",
        "default" => "passive",
        other => other,
    };
    if method == "active" {
        return active().await;
    }

    let local = source.local_reading(env, now).await;
    let mut reading = local.and_then(|card| {
        let windows = live_windows(&card, now);
        (!windows.is_empty()).then_some(Card { windows, ..card })
    });
    if reading.is_some() || method == "passive" {
        reading = with_passive_logs(source, reading, env, now).await;
    }
    let read = reading.as_ref().and_then(read_at);
    let fresh = read.is_some_and(|at| at <= now && now - at <= FRESH_FOR_MS);
    let early = method == "hybrid" && source.can_refresh_early(env);
    if fresh && early {
        let mut cached = last_query.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(query) = cached.as_ref() {
            // A delayed local update can arrive after a newer account reply.
            // Each window expires independently.
            let remaining = live_windows(query, now);
            let newer = read_at(query)
                .is_some_and(|at| read.is_some_and(|read| at > read) && at <= now && now - at < REFRESH_EARLY_AT_MS);
            if newer && !remaining.is_empty() {
                return vec![Card {
                    windows: remaining,
                    ..query.clone()
                }];
            }
            *cached = None;
        }
    }
    if let Some(card) = reading
        .as_ref()
        .filter(|_| fresh && (!early || read.is_some_and(|at| now - at < REFRESH_EARLY_AT_MS)))
    {
        return vec![card.clone()];
    }

    if method == "hybrid" {
        let mut result = active().await;
        if early {
            if let Some(card) = result.first_mut().filter(|card| card.state == State::Ready) {
                card.windows = live_windows(card, now);
            }
        }
        let ready = result
            .first()
            .filter(|card| card.state == State::Ready && !card.windows.is_empty());
        if early {
            *last_query.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = ready.cloned();
        }
        let Some(mut reading) = reading else { return result };
        let not_older = ready
            .and_then(read_at)
            .is_some_and(|at| read.is_some_and(|read| at >= read));
        if not_older {
            return result;
        }
        if !fresh {
            reading.message = Some("No newer account reading. Showing the last local snapshot.".to_string());
        }
        return vec![reading];
    }
    let identity = source.identity();
    vec![reading.unwrap_or_else(|| {
        let mut card = Card::base(&identity, State::NeedsConfiguration, "Local data only", None);
        card.short_name = identity.id.chars().take(2).collect::<String>().to_uppercase();
        card.accent = "#888888".to_string();
        card.source_kind = Some("local_cache");
        card.message = Some("Waiting for a local quota reading. Active queries are off.".to_string());
        card.empty_local_reading = true;
        card
    })]
}
