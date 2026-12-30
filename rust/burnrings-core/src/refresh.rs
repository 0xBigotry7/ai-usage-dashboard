//! When a source is asked again.
//!
//! Ported from `createProviderRefreshCoordinator` in
//! `collector/provider-refresh.mjs`. The collector ticks every minute; a
//! source is only contacted when its own clock says so, however often a
//! client polls or the user presses refresh. That keeps a busy screen from
//! turning into traffic at the vendor.
//!
//!   answer        -> next attempt after the poll interval (5 minutes)
//!   brief failure -> one retry after 3 s, then 2, 5, 10, 30 min apart
//!   not signed in -> no quick retry: only the user can fix it
//!
//! Not ported: the sleep/wake allowances (`sleptSince`), HTTP 429 and
//! `Retry-After`, which no CLI source produces.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;

use crate::model::{Card, State};
use crate::source::{Env, Source};
use crate::text::now_ms;

#[derive(Clone, Debug)]
pub struct Timing {
    pub poll_interval_ms: i64,
    pub retry_delay_ms: u64,
    pub backoff_ms: Vec<i64>,
    /// Failed rounds before the last good reading gives way to the error.
    pub failure_threshold: u32,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            poll_interval_ms: 5 * 60_000,
            retry_delay_ms: 3_000,
            backoff_ms: vec![2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000],
            failure_threshold: 3,
        }
    }
}

#[derive(Default)]
struct ClockState {
    failure_count: u32,
    last_ready: Option<Card>,
    last_result: Option<Card>,
    next_manual_attempt_at: i64,
    next_attempt_at: i64,
    /// The request that is under way, for a round that begins before it ends.
    pending: Option<watch::Receiver<Option<Card>>>,
}

/// One source's refresh clock.
pub struct Coordinator {
    timing: Timing,
    state: Mutex<ClockState>,
}

// The last good reading, with its own `updatedAt`: clients work out from that
// how old it is.
fn stale_result(last_ready: &Card, failed: &Card, failure_count: u32, threshold: u32) -> Card {
    let retry = format!(
        "Stale data · retrying ({failure_count}/{threshold}): {}",
        failed
            .message
            .as_deref()
            .filter(|message| !message.is_empty())
            .unwrap_or("Temporarily unable to fetch quota data")
    );
    let mut card = last_ready.clone();
    card.message = Some(match card.message.as_deref().filter(|message| !message.is_empty()) {
        Some(own) => format!("{own} · {retry}"),
        None => retry,
    });
    card
}

impl Coordinator {
    pub fn new(timing: Timing) -> Arc<Self> {
        Arc::new(Coordinator {
            timing,
            state: Mutex::new(ClockState::default()),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ClockState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn read(&self, source: &dyn Source, env: &Env, force: bool) -> Card {
        let interval = self.timing.poll_interval_ms;
        {
            let mut state = self.lock();
            let now = now_ms();
            // A manual refresh skips the wait only when the last answer was "not
            // set up" or "not signed in": the user has probably just fixed it.
            // Even then it counts once per interval.
            let configuration_failure = matches!(
                state.last_result.as_ref().map(|card| card.state),
                Some(State::AuthError | State::NeedsConfiguration)
            );
            let can_retry_configuration = force && configuration_failure && now >= state.next_manual_attempt_at;
            if let Some(last) = &state.last_result {
                if now < state.next_attempt_at && !can_retry_configuration {
                    return last.clone();
                }
            }
            if force && configuration_failure {
                state.next_manual_attempt_at = now + interval;
            }
        }

        let mut result = source.collect(env).await;
        if result.is_transient_error() {
            tokio::time::sleep(Duration::from_millis(self.timing.retry_delay_ms)).await;
            result = source.collect(env).await;
        }

        let mut state = self.lock();
        if !result.is_transient_error() {
            state.failure_count = 0;
            state.next_attempt_at = now_ms() + interval;
            // Signed out or not set up is an answer too. The reading from before
            // it must not come back, as "retrying", when the next attempt merely
            // times out.
            state.last_ready = (result.state == State::Ready).then(|| result.clone());
            state.last_result = Some(result.clone());
            return result;
        }
        state.failure_count += 1;
        let index = (state.failure_count as usize - 1).min(self.timing.backoff_ms.len().saturating_sub(1));
        let delay = self.timing.backoff_ms.get(index).copied().unwrap_or(interval);
        state.next_attempt_at = now_ms() + delay;
        if let Some(last_ready) = state
            .last_ready
            .as_ref()
            .filter(|_| state.failure_count < self.timing.failure_threshold)
        {
            result = stale_result(last_ready, &result, state.failure_count, self.timing.failure_threshold);
        }
        state.last_result = Some(result.clone());
        result
    }

    /// The source's card: the last one while its clock says to wait, a new
    /// one otherwise. A call made while a request is under way joins it
    /// instead of sending a second one.
    pub async fn collect(self: &Arc<Self>, source: Arc<dyn Source>, env: Env, force: bool) -> Card {
        let mut receiver = {
            let mut state = self.lock();
            match &state.pending {
                Some(receiver) => receiver.clone(),
                None => {
                    let (sender, receiver) = watch::channel(None);
                    state.pending = Some(receiver.clone());
                    let clock = Arc::clone(self);
                    // Its own task: the request goes on when the caller stops waiting.
                    tokio::spawn(async move {
                        let card = clock.read(source.as_ref(), &env, force).await;
                        clock.lock().pending = None;
                        let _ = sender.send(Some(card));
                    });
                    receiver
                }
            }
        };
        loop {
            if let Some(card) = receiver.borrow_and_update().clone() {
                return card;
            }
            if receiver.changed().await.is_err() {
                // The task ended without an answer: it panicked.
                self.lock().pending = None;
                let last = self.lock().last_result.clone();
                return last.unwrap_or_else(|| {
                    let mut card = Card::base(&IDENTITY_UNKNOWN, State::Error, "collector", None);
                    card.message = Some("Provider adapter temporarily unavailable".to_string());
                    card
                });
            }
        }
    }
}

const IDENTITY_UNKNOWN: crate::model::Identity = crate::model::Identity {
    id: "unknown",
    name: "Unknown",
    short_name: "??",
    accent: "#7bf1a8",
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Identity, TokenUsage, Window};
    use crate::source::{BoxFuture, Field};
    use std::sync::atomic::{AtomicUsize, Ordering};

    const ID: Identity = Identity {
        id: "fake",
        name: "Fake",
        short_name: "FK",
        accent: "#000000",
    };

    /// Answers with the next state in its script, then repeats the last one.
    struct Scripted {
        calls: AtomicUsize,
        script: Vec<State>,
    }

    impl Source for Scripted {
        fn identity(&self) -> Identity {
            ID
        }
        fn fields(&self) -> &'static [Field] {
            &[]
        }
        fn configured(&self, _: &Env) -> bool {
            true
        }
        fn can_query(&self, _: &Env) -> bool {
            true
        }
        fn collect<'a>(&'a self, _: &'a Env) -> BoxFuture<'a, Card> {
            Box::pin(async move {
                let call = self.calls.fetch_add(1, Ordering::SeqCst);
                let state = self.script[call.min(self.script.len() - 1)];
                let mut card = Card::base(&ID, state, "test", Some("2026-01-01T00:00:00.000Z".into()));
                if state != State::Ready {
                    card.message = Some("boom".into());
                    card.retryable = Some(state == State::Error);
                }
                card
            })
        }
        fn local_reading<'a>(&'a self, _: &'a Env, _: i64) -> BoxFuture<'a, Option<Card>> {
            Box::pin(async { None })
        }
        fn passive_logs<'a>(&'a self, _: &'a Env, _: &'a [Window], _: i64) -> BoxFuture<'a, Vec<TokenUsage>> {
            Box::pin(async { Vec::new() })
        }
        fn can_refresh_early(&self, _: &Env) -> bool {
            false
        }
    }

    fn quick() -> Timing {
        Timing {
            retry_delay_ms: 1,
            ..Timing::default()
        }
    }

    #[tokio::test]
    async fn an_answer_is_kept_for_the_interval_whatever_is_asked() {
        let source = Arc::new(Scripted {
            calls: AtomicUsize::new(0),
            script: vec![State::Ready],
        });
        let clock = Coordinator::new(quick());
        for force in [false, true, true, false] {
            assert_eq!(
                clock.collect(source.clone(), Env::new(), force).await.state,
                State::Ready
            );
        }
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_failure_is_retried_once_then_backs_off_and_keeps_the_last_reading() {
        let source = Arc::new(Scripted {
            calls: AtomicUsize::new(0),
            script: vec![State::Ready, State::Error],
        });
        let clock = Coordinator::new(quick());
        clock.collect(source.clone(), Env::new(), false).await;
        clock.lock().next_attempt_at = 0;
        let stale = clock.collect(source.clone(), Env::new(), false).await;
        // One attempt and one retry.
        assert_eq!(source.calls.load(Ordering::SeqCst), 3);
        assert_eq!(stale.state, State::Ready);
        assert_eq!(stale.message.as_deref(), Some("Stale data · retrying (1/3): boom"));
        let wait = clock.lock().next_attempt_at - now_ms();
        assert!((110_000..=120_000).contains(&wait), "{wait}");
        // Waiting: nothing is asked, forced or not.
        clock.collect(source.clone(), Env::new(), true).await;
        assert_eq!(source.calls.load(Ordering::SeqCst), 3);
        for expected in [State::Ready, State::Error] {
            clock.lock().next_attempt_at = 0;
            assert_eq!(clock.collect(source.clone(), Env::new(), false).await.state, expected);
        }
        let wait = clock.lock().next_attempt_at - now_ms();
        assert!((590_000..=600_000).contains(&wait), "{wait}");
    }

    #[tokio::test]
    async fn a_missing_sign_in_is_asked_again_only_on_request_and_once_per_interval() {
        let source = Arc::new(Scripted {
            calls: AtomicUsize::new(0),
            script: vec![State::AuthError],
        });
        let clock = Coordinator::new(quick());
        clock.collect(source.clone(), Env::new(), false).await;
        clock.collect(source.clone(), Env::new(), false).await;
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
        clock.collect(source.clone(), Env::new(), true).await;
        clock.collect(source.clone(), Env::new(), true).await;
        assert_eq!(source.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_second_caller_joins_the_request_under_way() {
        struct Slow(AtomicUsize);
        impl Source for Slow {
            fn identity(&self) -> Identity {
                ID
            }
            fn fields(&self) -> &'static [Field] {
                &[]
            }
            fn configured(&self, _: &Env) -> bool {
                true
            }
            fn can_query(&self, _: &Env) -> bool {
                true
            }
            fn collect<'a>(&'a self, _: &'a Env) -> BoxFuture<'a, Card> {
                Box::pin(async move {
                    self.0.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    Card::base(&ID, State::Ready, "test", None)
                })
            }
            fn local_reading<'a>(&'a self, _: &'a Env, _: i64) -> BoxFuture<'a, Option<Card>> {
                Box::pin(async { None })
            }
            fn passive_logs<'a>(&'a self, _: &'a Env, _: &'a [Window], _: i64) -> BoxFuture<'a, Vec<TokenUsage>> {
                Box::pin(async { Vec::new() })
            }
            fn can_refresh_early(&self, _: &Env) -> bool {
                false
            }
        }
        let source = Arc::new(Slow(AtomicUsize::new(0)));
        let clock = Coordinator::new(quick());
        let (first, second) = tokio::join!(
            clock.collect(source.clone(), Env::new(), false),
            clock.collect(source.clone(), Env::new(), true)
        );
        assert_eq!((first.state, second.state), (State::Ready, State::Ready));
        assert_eq!(source.0.load(Ordering::SeqCst), 1);
    }
}
