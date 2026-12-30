//! What the macOS widget shows: one line per plan.
//!
//! Ported from `widgetSnapshot` in `collector/desktop-preferences.mjs`.

use serde::Serialize;

use crate::model::{Card, State};
use crate::text::{iso, js_date_parse, js_round};

const STALE_AFTER_MS: i64 = 10 * 60_000;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetPool {
    pub id: String,
    pub name: String,
    pub remaining: i64,
    pub reset: Option<String>,
    pub day_only: bool,
    pub stale: bool,
    pub stale_at: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct WidgetSnapshot {
    pub enabled: bool,
    pub language: Option<String>,
    pub pools: Vec<WidgetPool>,
}

// The sandboxed widget can't read the app's settings, so the language comes
// along with the reading, also when readings are off.
pub fn widget_snapshot(cards: &[Card], enabled: bool, now: i64, language: Option<String>) -> WidgetSnapshot {
    let mut pools = Vec::new();
    if !enabled {
        return WidgetSnapshot {
            enabled: false,
            language,
            pools,
        };
    }
    for card in cards.iter().filter(|card| card.state == State::Ready) {
        let with_quota: Vec<_> = card
            .windows
            .iter()
            .filter(|window| window.used_percent.is_some_and(f64::is_finite))
            .collect();
        let Some(window) = with_quota
            .iter()
            .find(|window| window.id == "weekly")
            .or(with_quota.last())
        else {
            continue;
        };
        // A window stops being valid at its reset time; one whose time cannot
        // be read is rejected rather than kept alive forever.
        if let Some(resets) = window.resets_at.as_deref().filter(|text| !text.is_empty()) {
            if js_date_parse(resets).is_none_or(|expiry| expiry <= now) {
                continue;
            }
        }
        let read_at = card.updated_at.as_deref().and_then(js_date_parse);
        let ages = card.source_kind != Some("manual");
        let stale_at = read_at.filter(|_| ages).map(|at| at + STALE_AFTER_MS);
        let used = window.used_percent.unwrap_or(0.0);
        pools.push(WidgetPool {
            id: card.id.clone(),
            name: card.name.clone(),
            remaining: js_round((100.0 - used).clamp(0.0, 100.0)) as i64,
            reset: window.resets_at.clone().filter(|text| !text.is_empty()),
            day_only: false,
            stale: ages && read_at.is_none_or(|at| now - at > STALE_AFTER_MS),
            // WidgetKit may not ask again for a long time, so the widget is
            // told when this reading turns stale and can mark it by itself.
            stale_at: stale_at.map(iso),
        });
    }
    pools.sort_by(|left, right| {
        left.stale
            .cmp(&right.stale)
            .then(left.remaining.cmp(&right.remaining))
            .then_with(|| left.id.cmp(&right.id))
    });
    WidgetSnapshot {
        enabled: true,
        language,
        pools,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::antigravity::normalize_usage;
    use crate::text::now_ms;

    #[test]
    fn shows_the_last_window_and_when_it_turns_stale() {
        let now = now_ms();
        let card = normalize_usage(
            "Gemini Models\tWeekly Limit Remaining\t75%\t2099-01-02T21:46:48Z\nClaude and GPT Models\tWeekly Limit Remaining\t100%\t\n",
            &iso(now - 60_000),
        )
        .expect("card");
        let widget = widget_snapshot(std::slice::from_ref(&card), true, now, None);
        assert_eq!(widget.pools.len(), 1);
        let pool = &widget.pools[0];
        assert_eq!(
            (pool.id.as_str(), pool.remaining, pool.stale),
            ("antigravity", 75, false)
        );
        assert_eq!(pool.reset.as_deref(), Some("2099-01-02T21:46:48.000Z"));
        assert_eq!(pool.stale_at.as_deref(), Some(iso(now + 9 * 60_000).as_str()));
        assert!(widget_snapshot(std::slice::from_ref(&card), true, now + 11 * 60_000, None).pools[0].stale);
        assert!(widget_snapshot(&[card], false, now, Some("zh".into())).pools.is_empty());
    }
}
