//! One description of a plan card's rings, for every surface that draws them.
//!
//! Ported from `buildGauge` in `collector/gauge.mjs`. A ring is a limit that
//! can stop work on its own. Limits on the same allowance share a pool,
//! longest window first; a second allowance inside the same plan is a second
//! pool. Not ported: scoped rings of another source (Claude Fable) and the
//! measured monthly cycle, which no window of this source has.

use crate::model::{Card, Gauge, Pool, Ring, Window};
use crate::text::quota_timestamp;

const DAY: i64 = 86_400;
const MAX_MONTH_SECONDS: i64 = 31 * DAY + 7_200;
const MAX_RINGS_PER_POOL: usize = 3;

fn span(window: &Window) -> (String, String, String) {
    let seconds = window.duration_seconds;
    let names = |caption: &str, tag: &str, long: &str| (caption.to_string(), tag.to_string(), long.to_string());
    if (28 * DAY - 7_200..=MAX_MONTH_SECONDS).contains(&seconds) {
        names("This month", "Mo", "Monthly")
    } else if seconds == 7 * DAY {
        names("This week", "Wk", "Weekly")
    } else if seconds == 18_000 {
        names("This session", "5h", "5-hour")
    } else {
        let label = if window.label.trim().is_empty() {
            window.id.as_str()
        } else {
            window.label.trim()
        };
        names(label, label, label)
    }
}

fn ring(source: &str, window: &Window) -> Ring {
    let (caption, tag, long) = span(window);
    Ring {
        id: window.id.clone(),
        source: source.to_string(),
        window_id: window.id.clone(),
        scope: None,
        caption,
        tag,
        long,
        duration_seconds: (window.duration_seconds > 0).then_some(window.duration_seconds),
        used_percent: window.used_percent,
        resets_at: window.resets_at.clone().filter(|text| quota_timestamp(text).is_some()),
        reset_date: None,
    }
}

fn slug(text: &str) -> String {
    let mut slug = String::new();
    for character in text.to_lowercase().chars() {
        if character.is_ascii_lowercase() || character.is_ascii_digit() {
            slug.push(character);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.strip_prefix('-').unwrap_or(&slug);
    let slug = slug.strip_suffix('-').unwrap_or(slug);
    if slug.is_empty() {
        "pool".to_string()
    } else {
        slug.to_string()
    }
}

struct Draft {
    key: String,
    pool: Pool,
    rank: i64,
}

pub fn build_gauge(card: &Card) -> Option<Gauge> {
    if card.id.is_empty() {
        return None;
    }
    let mut drafts: Vec<Draft> = Vec::new();
    let usable = card.windows.iter().filter(|window| {
        !window.id.is_empty()
            && window.id != "balance"
            && window
                .used_percent
                .is_some_and(|used| used.is_finite() && (0.0..=100.0).contains(&used))
    });
    for window in usable {
        let position = match drafts.iter().position(|draft| draft.key == window.group) {
            Some(position) => position,
            None => {
                drafts.push(Draft {
                    key: window.group.clone(),
                    pool: Pool {
                        id: if window.group.is_empty() {
                            "main".to_string()
                        } else {
                            slug(&window.group)
                        },
                        name: (!window.group.is_empty()).then(|| window.group.clone()),
                        brand: window.group_brand.clone(),
                        rings: Vec::new(),
                    },
                    rank: window.group_rank,
                });
                drafts.len() - 1
            }
        };
        let pool = &mut drafts[position].pool;
        if pool.brand.is_none() {
            pool.brand = window.group_brand.clone();
        }
        let new_ring = ring(&card.id, window);
        match pool.rings.iter_mut().find(|known| known.id == new_ring.id) {
            Some(known) => *known = new_ring,
            None => pool.rings.push(new_ring),
        }
    }
    if drafts.is_empty() {
        return None;
    }
    drafts.sort_by_key(|draft| draft.rank);
    let mut ids: Vec<String> = Vec::new();
    let mut pools = Vec::new();
    for draft in drafts {
        let mut pool = draft.pool;
        let base = pool.id.clone();
        let mut suffix = 2;
        while ids.contains(&pool.id) {
            pool.id = format!("{base}-{suffix}");
            suffix += 1;
        }
        ids.push(pool.id.clone());
        // Longest window first: the outermost ring.
        pool.rings
            .sort_by_key(|ring| std::cmp::Reverse(ring.duration_seconds.unwrap_or(0)));
        pool.rings.truncate(MAX_RINGS_PER_POOL);
        pools.push(pool);
    }
    let views: Vec<&'static str> = if pools.len() > 1 {
        vec!["inside", "beside"]
    } else if pools[0].rings.len() > 1 {
        vec!["concentric", "inside"]
    } else {
        vec!["concentric"]
    };
    let default_view = views[usize::from(views.len() > 1 && pools.len() > 1)];
    Some(Gauge {
        pools,
        views,
        default_view,
    })
}

/// Adds `gauge` to every card that has limits to draw.
pub fn with_gauges(cards: Vec<Card>) -> Vec<Card> {
    cards
        .into_iter()
        .map(|mut card| {
            card.gauge = build_gauge(&card);
            card
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::antigravity::normalize_usage;

    #[test]
    fn two_allowances_are_two_pools_longest_window_first() {
        let card = normalize_usage(
            "Gemini Models\tWeekly Limit Remaining\t75%\t2027-01-02T21:46:48Z\n\
             Gemini Models\tFive Hour Limit Remaining\t89%\t2026-12-30T20:01:00Z\n\
             Claude and GPT Models\tWeekly Limit Remaining\t100%\t\n\
             Claude and GPT Models\tFive Hour Limit Remaining\t100%\t\n",
            "2026-12-30T17:02:17.006Z",
        )
        .expect("card");
        let gauge = build_gauge(&card).expect("gauge");
        let pools: Vec<(&str, Option<&str>, Option<&str>)> = gauge
            .pools
            .iter()
            .map(|pool| (pool.id.as_str(), pool.name.as_deref(), pool.brand.as_deref()))
            .collect();
        assert_eq!(
            pools,
            [
                ("gemini", Some("Gemini"), None),
                ("claude", Some("Claude"), Some("claude"))
            ]
        );
        let rings: Vec<&str> = gauge.pools[0].rings.iter().map(|ring| ring.id.as_str()).collect();
        assert_eq!(rings, ["gemini_weekly", "gemini_5h"]);
        let weekly = &gauge.pools[0].rings[0];
        assert_eq!(
            (weekly.caption.as_str(), weekly.tag.as_str(), weekly.long.as_str()),
            ("This week", "Wk", "Weekly")
        );
        assert_eq!(weekly.resets_at.as_deref(), Some("2027-01-02T21:46:48.000Z"));
        assert_eq!(gauge.pools[1].rings[1].caption, "This session");
        assert_eq!(gauge.views, ["inside", "beside"]);
        assert_eq!(gauge.default_view, "beside");
    }

    #[test]
    fn one_pool_with_two_rings_is_concentric() {
        let card = normalize_usage(
            "Gemini Models\tWeekly Limit Remaining\t75%\t\nGemini Models\tFive Hour Limit Remaining\t89%\t\n",
            "2026-12-30T17:02:17.006Z",
        )
        .expect("card");
        let gauge = build_gauge(&card).expect("gauge");
        assert_eq!(gauge.views, ["concentric", "inside"]);
        assert_eq!(gauge.default_view, "concentric");
    }
}
