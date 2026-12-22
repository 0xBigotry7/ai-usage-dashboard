# Security model and limitations

## Security goals

Provider credentials should never enter:

- Git or build artifacts;
- the browser;
- SQLite or D1;
- sanitized snapshots;
- application logs.

These goals depend on keeping real values outside source-controlled files.

## Credential handling

- Codex credentials are read from the existing CLI file and never modified.
  The collector decodes the access token's JWT `exp` claim locally to report
  a precise "login expired" message; it never calls the OAuth refresh
  endpoint. This is deliberate: the codex CLI's refresh tokens are single-use
  (rotating — the auth service rejects a replayed refresh token with
  `refresh_token_reused` and forces a fresh sign-in), and the CLI may keep
  its canonical tokens in the OS keyring rather than `auth.json`. Refreshing
  outside the CLI could therefore invalidate the user's real Codex session.
- Claude Code: with `USAGE_HUB_CLAUDE_BIN` set, Claude Code fetches its own
  plan usage and the collector reads no credential. It is started in stream
  mode with one `get_usage` control request and no prompt, in safe mode with
  built-in tools disabled, strict MCP configuration, and session saving
  disabled. Managed settings and policy-configured hooks still apply. Without
  the executable, `USAGE_HUB_CLAUDE_OAUTH_USAGE=1` opts into reading the access
  token from the CLI's own store (macOS Keychain, or `.credentials.json`); it
  is never modified and is sent only to Claude's usage endpoint. For the same
  reason as Codex, the collector never calls the OAuth refresh endpoint.
- Where a vendor's own CLI can report usage, the collector asks that CLI
  instead of handling a token: Claude Code (`get_usage`), Codex
  (`codex app-server`, rate-limit read), Grok Build (its billing request over
  ACP) and Antigravity (`agy usage`).
  Each CLI owns its sign-in and renews it. The CLI is started with only
  `HOME`, `PATH`, the user name, `TMPDIR`, locale and proxy variables, plus
  the folder that holds its sign-in when one is set, so keys from the private
  env file never reach it.
- The readers that took a token from the Cursor desktop app were removed.
  Cursor stores that token encrypted, and the collector does not undo
  another product's protection.
- Optional provider keys (Kimi, OpenAI Admin, OpenRouter, DeepSeek, GitHub
  Copilot) are entered through a non-echoing prompt and stored in
  `~/.usage-hub/env` with mode `0600`, written via an atomic rename.
- Hosted ingest and viewer credentials are separate.
- `.env*`, `.openai/hosting.json`, private overlays, local databases, logs, and
  generated secret files are ignored by Git.

## Local log estimator

The Codex log estimator reads only lines containing `token_count`,
`turn_context`, or `session_meta`. It extracts numeric cumulative token
counters, a bounded model label, and only the rollout IDs/relationship fields
needed to recognize inherited counters. It does not include raw events in API
responses, SQLite, D1, or logs. Counting follows counter deltas per rollout.
When a fork or resumed rollout replays an ancestor's cumulative states with new
timestamps, the matching ancestor prefix is removed before novel child turns
are counted. The estimator emits both a local-day range and a subscription-cycle
range; the latter aligns with the weekly window embedded in events and falls
back to the trailing seven days. `totalTokens` equals input plus output when
those source counters exist. Cached input and reasoning output are exposed as
subsets and are not added again.

This is a data-minimization property, not a filesystem sandbox: the local
process still has the permissions of the user who starts it. Disable the scan
with `USAGE_HUB_CODEX_LOG_ESTIMATE=off` when that access is undesirable.

## Network boundaries

- The local collector listens only on loopback and rejects requests whose
  `Host` header is not `127.0.0.1`, `localhost`, or `[::1]` on its port.
- Provider overrides and cloud URLs must be credential-free HTTPS URLs.
- The macOS app asks `api.github.com` for the project's latest release once a
  day, unless updates are set to **Only on request**. The request carries the
  app's version and nothing else about the Mac or its accounts.
- An update is downloaded from that GitHub release. Its checksum comes from
  the same place, so it shows that the download is whole, not who made it. A
  copy signed with a Developer ID also refuses an update that its own team did
  not sign.
- The hosted ingest endpoint requires a bearer token and limits requests to
  64 KiB.
- Hosted usage responses require a viewer session and disable caching.
- Local SQLite and hosted D1 history are pruned automatically; only the most
  recent 31 days of samples are retained.

The viewer code is suitable for a personal dashboard, not a multi-tenant
service. There is no account system, RBAC, audit log, or built-in brute-force
rate limiter. Put a public deployment behind Cloudflare Access or another
identity layer when stronger controls are needed.

## Snapshot minimization

`sanitizeRemoteSnapshot()` constructs new objects from accepted fields. It
does not pass unknown properties through. It bounds:

- provider, window, and model identifiers;
- string lengths;
- token counts and percentages;
- provider/window/model counts;
- timestamps and request size.

The accepted schema has no field for hostnames, paths, raw events, prompts,
completions, message IDs, access tokens, refresh tokens, or API keys.

A provider's own words, such as an error message, are free text, so they are
cleaned before they leave this machine: `collector/outbound-snapshot.mjs`
replaces local paths with `[path]` and email addresses with `[account]`.

## Provider endpoint risk

The included quota adapters use endpoints observed in official clients:

- Codex: `https://chatgpt.com/backend-api/wham/usage`
- Kimi Code: `https://api.kimi.com/coding/v1/usages`

They are not documented as stable third-party APIs. Authentication, response
shapes, rate limits, or availability can change without notice. A provider
error is a compatibility signal, not proof that an account has no quota.

Use of provider accounts remains subject to the provider's current terms and
regional availability. This project does not bypass regional restrictions.

## Estimate limitations

Quota conversion appears only after the user configures a calibration capacity;
there is no default, and the value is not an official limit. Session-log totals
are exact for the numeric events that remain on this machine, but they are not
an account-wide bill: other devices, deleted sessions, missing ancestors, or
events the CLI never wrote can make them incomplete. The ancestry matcher
handles known fork/resume replay patterns but intentionally does not guess
across unrelated rollouts. Neither method is an invoice, subscription
entitlement, compliance record, or safe spending control.

## Reporting a vulnerability

Follow [SECURITY.md](../SECURITY.md). Do not publish credentials, private usage
data, raw logs, or a live vulnerable deployment in an issue.
