# Roadmap

The project is intentionally capability-led. Adding a provider is valuable only
when its data source is trustworthy and it adds a useful signal. A long list of
logos backed by fragile scraping is not a product goal.

## Under consideration

- **Account sync for a server over SSH**, in two commands. This is an outline,
  not a feature. `npx burnrings link` would print a sign-in address to open on
  any computer and ask for the one-time code, which the sync service already
  issues without a `callbackUrl`. An email or recovery code would do as well.
  `burnrings agent enable` would then install a user service (systemd, or
  launchd on a Mac) that reads local logs only and pushes to the same account.
  It would keep its session in `~/.usage-hub/cloud-sync.json` with mode `0600`,
  print what it sends before the first upload, and come with `link --remove`.
  Approving a server from the Mac app without pasting a code would need new
  device-code endpoints and one table on the Worker. Today a server can use the
  [headless agent](headless-agent.md) with a tunnel.

## Available in 1.1 and 1.2

- Token totals from local OpenCode, Gemini CLI, Qwen Code and Command Code
  sessions, alongside the four original readers.
- Configurable Z.AI, MiniMax, Volcengine, Alibaba Bailian and API relay adapters.
- Local history with detailed readings for 31 days and hourly archives for
  older data, plus optional account sync and a [headless agent](headless-agent.md).

## Shipped in 1.0.0

- The Mac app and web dashboard compare remaining quota against an even pace,
  with burn-rate exhaustion projections on over-pace windows. The Mac reset
  calendar shows personal deadlines and observed early recoveries, plus optional
  public reset news and forecasts. See [reset evidence](architecture.md#account-resets-and-public-forecasts).
- CLI `burnrings status [--json]` and `burnrings doctor [--json]`,
  one-click in-app updates for official macOS releases, 100% 8-language
  localization coverage, and end-to-end `USAGE_HUB_PORT` / `/display` filter
  support.
- Package checks compare the CLI and app collectors, and the test runner
  discovers new source and Worker suites automatically.

## Shipped in 0.11.0 and 0.12.0

- macOS: a dashboard window with a page per source, a panel that opens out of
  the notch, a desktop widget, eight languages, reorderable cards, and an update
  check. See the [macOS guide](../apps/macos-menu-bar/README.md).
- Every limit of a plan drawn as a ring, described once by the collector.
- Usage asked from the vendor's own tool (Claude Code, Codex, Grok Build,
  Antigravity) instead of handling its token, plus OpenCode Go through its
  documented endpoint.
- Default, passive, hybrid, and active quota methods, chosen per source.
- Several accounts of one source on one Mac.
- Observed spend, pace, and days left for prepaid balances.
- [BurnBoard](league.md): an optional page of local token totals, public
  standings to compare with, and opt-in community standings.

## Shipped in 0.9.0 to 0.10.2

- Claude Code as a source: token totals from its local session logs.
- `npx burnrings`, with the web dashboard and the macOS app prebuilt.
- `configure` commands for keys and capacities, without cloning the repository.
- Automatic Node.js discovery in the macOS app, and a precise message when a
  Codex sign-in has expired.

The [changelog](../CHANGELOG.md) has the details.

## Shipped in 0.8.1

- Separate “today recorded,” “subscription-cycle recorded,” and
  “quota conversion” layers in the web dashboard.
- Codex input/output, cache/reasoning subsets, session counts, and per-model
  totals from local `token_count` events.
- Ancestor-prefix replay removal for fork/resume rollouts, including retained
  delta baselines and shared-prefix handling when sibling ancestors are missing.
- Today's observed Token total and input/output composition in the macOS
  popover.

## Shipped in 0.8.0

- Native AppKit status item that keeps the first three providers visible in the
  menu bar, including explicit failure and stale-data states.
- Three-provider summary strip, branded provider cards, stable macOS Tahoe menu
  placement, and complete real quota-window details.
- Pace projections when a provider supplies both a real reset time and window
  duration, plus opt-in, cycle-deduplicated 70% / 80% / 90% alerts.
- Codex only renders windows supplied by the collector; the dashboard and menu
  app do not invent a five-hour quota.
- Token-estimate accuracy pass: quota conversion no longer assumes a built-in
  weekly capacity (unset means percentage-only display), session-log estimates
  align with the subscription quota window, split out cached input reads, and
  deduplicate resumed/forked sessions, and OpenAI Organization Usage no longer
  double-counts audio tokens.
- Collector hardening: loopback `Host` header validation, adapters that fail
  without taking down the rest of the collection, and 31-day history retention
  with a `truncated` flag on the history API.

## Shipped in 0.7.0

- Dedicated `/display` surface for 480×320 and 800×480 always-on screens, with
  automatic paging, fullscreen, and Screen Wake Lock controls.
- Native macOS menu-bar summaries for up to three providers, complete window
  details, stale-data warnings, available model-token totals, and a
  launch-at-login switch.
- Locally bundled provider artwork with text fallback for custom providers.
- Honest stale states and history placeholders instead of treating old or
  absent data as current zero usage.

## Highest-value next steps

1. **Predictive alerts and health controls** — add acceleration-aware
   forecasting, collector-outage and stale-data alerts, per-provider controls,
   and configurable cooldowns. Today there is one threshold for all sources and
   one alert per limit and cycle.
2. **Standardized capability schema** — let adapters declare quota windows,
   exact tokens, estimates, balances, costs, history, and refresh guarantees so
   every client can render unsupported fields honestly. The shared `gauge`
   description is a first step; the web dashboard doesn't draw it yet.
3. **Physical display integrations** — publish a stable, minimal endpoint and
   reference client for [AWTRIX 3](https://github.com/blueforcer/awtrix3) /
   Ulanzi TC001-class pixel displays without sending provider credentials to
   the device.
4. **Distributable macOS releases** — Developer ID signing, notarization, an
   Intel or universal build, and an optional Homebrew cask. Releases already
   carry a checksum; local ad-hoc builds remain available.
5. **Schema and endpoint resilience** — extract the custom snapshot JSON
   Schema, add fixtures for unstable provider endpoints, and expose adapter
   capability metadata through collector discovery.

## Provider expansion candidates

These are research directions, not commitments. Each candidate must pass the
design rules below before it becomes built-in support:

1. **ccusage JSON adapter** — reuse its provider-neutral CLI output instead of
   reimplementing log parsers for every supported coding agent.
2. **GitHub organization AI Credits** — extend the existing personally billed
   user adapter for organization-managed seats without broadening default
   token permissions.
3. **Team subscriptions** — investigate documented team or enterprise quota
   APIs where personal readings cannot establish a team's allowance.
4. **Kilo and other coding agents** — add through isolated adapters or the
   custom snapshot protocol.

## Design rules for expansion

- Public or documented APIs are preferred.
- Local logs must be parsed without exporting message content.
- Browser-cookie extraction is not a default integration strategy.
- Every adapted implementation must be credited with its license.
- A provider can fail without blocking the rest of the dashboard.
- Quota, observed tokens, estimated cost, and subscription limits remain
  separate concepts.
- Missing capability data stays visibly absent; adapters must not fabricate a
  normalized percentage only to fit the UI.
- New adapters should be isolated and fixture-tested before they are enabled by
  default.

The provider breadth in
[CodexBar](https://github.com/steipete/CodexBar) and the local-log coverage in
[ccusage](https://github.com/ccusage/ccusage) are useful references. No future
adapter should copy code without license review and explicit attribution.
