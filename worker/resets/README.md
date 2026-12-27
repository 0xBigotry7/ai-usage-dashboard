# AI Usage Dashboard public reset feed

The native Mac client reads [the public feed](https://ai-resets.sailinglabs.ai/v1/resets.json) only when the user turns on reset news and collection is running. Every installation requests the same URL. The Worker can see network metadata such as IP addresses. It stores no client records in its Durable Object. Only the Mac reads local recovery history or matches accounts.

## Operation

Use Node's built-in test runner and Wrangler in this directory. The Worker deploys separately from the Dashboard and its account data. Use the intended Cloudflare account and the dedicated custom domain configured in `wrangler.jsonc`. Keep previews and workers.dev disabled.

```sh
node --test *.test.mjs
wrangler deploy --config wrangler.jsonc
curl -i https://ai-resets.sailinglabs.ai/v1/resets.json
curl -i https://ai-resets.sailinglabs.ai/healthz
```

One named SQLite Durable Object holds the most recent source documents and a compact snapshot. The first request arms the alarm. During startup the feed may return 503 with Retry-After. The alarm runs independently of user traffic, polls SI Resets and Codex Reset every five minutes and both AI Resets files every fifteen minutes. Each source honors Retry-After independently. Edge copies last 60 seconds. A failed fetch retains the last valid source for up to two hours and marks it delayed. Documents over one day old and forecasts over twelve hours old are excluded. The feed refuses snapshots older than twenty minutes.

`GET /healthz` reports the most recent assembly, per-source publication, fetch and retry times, and next alarm in Unix milliseconds. Check for `ok` on all five inputs. A partial outage leaves other sources online. Verify that `generatedAt` advances between checks at least six minutes apart. Public endpoints accept GET and HEAD without parameters. There is no client-triggered refresh or upload endpoint.

## Evidence and credits

* [SI Resets](https://si-resets.com/) supplies sourced announcements and deadlines under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
* [codex-reset.com](https://codex-reset.com/) supplies a [timeline and a cadence model](https://codex-reset.com/developers/). When no official announcement is active, the Codex forecast uses the raw joint probabilities including banked resets. When an active, verified official vendor announcement (`dated_commitment` or `promise`, `signalScore >= 70`) is pending within 24–48 hours, it takes precedence over historical cadence baselines in `forecasts` (`basis: "official_announcement"`, preserving the downweighted cadence values in `historicalP24`/`historicalP48`). The optional event field `signalScore` carries the publisher’s 0–100 official announcement score for a future full reset (including parsed explicit official deadlines when upstream omits `window.target_at`), and is removed on observation, conflict or expiry. The Mac highlights scores of 80 or more, without modifying any account time.
* [AI Resets](https://airesets.dev/) supplies verified announcements and [forecasts](https://airesets.dev/forecast/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its Claude model includes banked resets. Its Codex and Grok models cover full resets. For Antigravity the Worker counts verified reset days and adjacent pairs containing a reset over the last 90 complete UTC days. It requires prior coverage and at least three distinct reset days.

The Worker normalizes timestamps, deduplicates primary references and rounds percentages. Several copies of one post count as one announcement. External observation requires an explicit, dated observation. Conflicting claims suppress timing and local matching. A personal recovery is a time correlation with a measured increase from the local collector. Banked grants and temporary boosts are excluded from automatic matching.

The latest valid model for each provider supplies both cumulative horizons measured from its `asOf` timestamp. The feed retains scope, sample size when available and a caution for limited evidence. It does not average estimates with different scopes. The client displays an estimate independently of a pending announcement. The probability does not amend account reset deadlines or ring progress.
