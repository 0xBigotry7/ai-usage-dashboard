//! The reading the AGY status line left on disk.
//!
//! Ported from `cardFromSnapshot` in `collector/agy-statusline.mjs`. Only the
//! reader: the writer (`burnrings agy-statusline`) stays in the Node CLI.

use serde_json::Value;

use crate::model::{Card, Identity, State, Window};
use crate::text::{iso, js_round};

const METERS: [(&str, i64, &str); 2] = [("gemini_5h", 18_000, "5 hours"), ("gemini_weekly", 604_800, "Weekly")];
const MAX_DATE_MS: f64 = 8.64e15;
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// `Number.isSafeInteger`.
fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX_SAFE).then_some(number as i64)
}

pub fn default_quota_path(home: &str) -> std::path::PathBuf {
    std::path::Path::new(home)
        .join(".usage-hub")
        .join("antigravity-quota.json")
}

pub fn card_from_snapshot(identity: &Identity, snapshot: &Value, now: i64) -> Option<Card> {
    let at = snapshot.get("capturedAt").and_then(safe_integer)?;
    if snapshot.get("version").and_then(Value::as_f64) != Some(1.0) || at <= 0 || at > now || now as f64 > MAX_DATE_MS {
        return None;
    }
    let mut windows = Vec::new();
    for (id, seconds, label) in METERS {
        let Some(limit) = snapshot.get("limits").and_then(|limits| limits.get(id)) else {
            continue;
        };
        let Some(remaining) = limit.get("remaining").and_then(Value::as_f64) else {
            continue;
        };
        if !(0.0..=1.0).contains(&remaining) {
            continue;
        }
        let end = match limit.get("resetMs") {
            Some(Value::Null) => {
                if remaining != 1.0 || now >= at + seconds * 1000 {
                    continue;
                }
                None
            }
            Some(value) => match safe_integer(value) {
                Some(end) if end > now && end <= at + seconds * 1000 + 300_000 => Some(end),
                _ => continue,
            },
            None => continue,
        };
        windows.push(Window {
            id: id.to_string(),
            label: format!("Gemini models · {label}"),
            duration_seconds: seconds,
            used_percent: Some(js_round((1.0 - remaining) * 10_000.0) / 100.0),
            resets_at: end.map(iso),
            group: "Gemini".to_string(),
            group_brand: None,
            group_rank: 0,
            used: None,
            limit: None,
            remaining: None,
        });
    }
    if windows.is_empty() {
        return None;
    }
    let mut card = Card::base(identity, State::Ready, "Antigravity CLI status line", Some(iso(at)));
    card.source_kind = Some("local_cache");
    card.windows = windows;
    card.token_usage = Some(None);
    card.token_estimates = Some(Vec::new());
    Some(card)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const AG: Identity = Identity {
        id: "antigravity",
        name: "Antigravity",
        short_name: "AG",
        accent: "#94b9ff",
    };

    // tests/agy-statusline.test.mjs: the read rules.
    #[test]
    fn reads_a_snapshot_by_the_rules_of_the_writer() {
        let now = 1_800_000_000_000_i64;
        let snapshot = json!({ "version": 1, "capturedAt": now - 60_000, "limits": {
            "gemini_5h": { "remaining": 1, "resetMs": null },
            "gemini_weekly": { "remaining": 0.7512, "resetMs": now + 86_400_000 },
        }});
        let card = card_from_snapshot(&AG, &snapshot, now).expect("card");
        assert_eq!(card.source, "Antigravity CLI status line");
        assert_eq!(card.updated_at.as_deref(), Some(iso(now - 60_000).as_str()));
        assert_eq!(card.windows.len(), 2);
        assert_eq!(card.windows[0].used_percent, Some(0.0));
        assert_eq!(card.windows[0].resets_at, None);
        assert_eq!(card.windows[1].used_percent, Some(24.88));
        assert_eq!(card.windows[1].label, "Gemini models · Weekly");
    }

    #[test]
    fn refuses_what_cannot_be_trusted() {
        let now = 1_800_000_000_000_i64;
        let limits = json!({ "gemini_weekly": { "remaining": 0.5, "resetMs": now + 1000 } });
        // From the future, or another version.
        assert!(card_from_snapshot(
            &AG,
            &json!({ "version": 1, "capturedAt": now + 1, "limits": limits }),
            now
        )
        .is_none());
        assert!(card_from_snapshot(&AG, &json!({ "version": 2, "capturedAt": now, "limits": limits }), now).is_none());
        // A reset that has passed, a used bucket without a reset, a full one older than its window.
        for limits in [
            json!({ "gemini_weekly": { "remaining": 0.5, "resetMs": now } }),
            json!({ "gemini_5h": { "remaining": 0.5, "resetMs": null } }),
            json!({ "gemini_5h": { "remaining": 0.5 } }),
            json!({ "gemini_5h": { "remaining": 1.5, "resetMs": now + 1000 } }),
        ] {
            assert!(card_from_snapshot(
                &AG,
                &json!({ "version": 1, "capturedAt": now - 1, "limits": limits }),
                now
            )
            .is_none());
        }
        let old = json!({ "version": 1, "capturedAt": now - 18_000_000, "limits": { "gemini_5h": { "remaining": 1, "resetMs": null } } });
        assert!(card_from_snapshot(&AG, &old, now).is_none());
    }
}
