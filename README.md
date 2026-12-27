# BurnRings

> Formerly **BurnRings** — local-first AI quota rings, **BurnBoard** rankings, and **NextReset** calendar.

[![CI](https://github.com/0xBigotry7/ai-usage-dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/0xBigotry7/ai-usage-dashboard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/0xBigotry7/ai-usage-dashboard)](https://github.com/0xBigotry7/ai-usage-dashboard/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-5FA04E.svg)](package.json)
[![macOS 14+](https://img.shields.io/badge/macOS-14%2B-111111.svg)](apps/macos-menu-bar/README.md)

**One glance at every AI subscription you burn: quota windows, reset timers,
balances, and real token counts — collected locally, shown your way.**

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/overview-light.png">
  <img src="docs/images/menu-bar-overview.png" alt="The macOS window: a sidebar of sources and a row of cards, each drawing its limits as rings, with a pay-as-you-go balance below" width="880">
</picture>

*The macOS app in its offline demo. Every number in these pictures is made up.*

[中文说明](README.zh-CN.md) · [Quick start](#quick-start) ·
[The macOS app](#the-macos-app) · [BurnBoard](#burnboard) ·
[Supported sources](#supported-sources) · [Documentation](#documentation)

Your AI coding tools each hide usage in a different place. This tool reads
them all on your own machine and shows one honest picture on three surfaces:

- **macOS app** (macOS 14 or later) — a window with a reset calendar, a panel
  that opens from the notch, a menu bar popover, and a desktop widget, in eight
  languages;
- **Browser dashboard** — quota rings, pace markers, reset countdowns,
  balances, layered token views, history trends;
- **Always-on display** — a `/display` view built for 480×320 / 800×480
  screens next to your monitor.

Out of the box it understands **OpenAI Codex, Claude Code, Grok Build,
Antigravity, Kimi Code, OpenCode Go, GitHub Copilot, the OpenAI API,
OpenRouter, and DeepSeek**, keeps a Meta Muse card you fill in by hand, and
has a documented snapshot schema for anything else.

Your usage stays on your machine unless you turn on cloud sync or submit a
League score yourself: the collector runs on `127.0.0.1`, asks each vendor's
own tool or billing endpoint for the numbers, and never exports message content
or puts a provider credential in the repo or the browser.

## What stays local

Provider tools and billing endpoints authenticate requests to their own
services. The browser and optional sync service receive no provider keys.
The local API has no password, so other programs and users on this computer
can read usage. Review [the local API boundaries](docs/security.md#network-boundaries)
before running it on a shared computer.

- **Local-only by default.** The collector binds `127.0.0.1` and rejects
  requests with a non-loopback `Host` header (`collector/server.mjs`). There
  is no telemetry and no analytics. To read your quotas, the collector contacts
  only the providers you use. The macOS app also asks GitHub for the latest
  release once a day; set **General › When a new version is out** to **Only
  on request** to stop that. **Reset news and forecasts** in the macOS app is
  off until you turn it on. BurnBoard is off until you turn it on, and
  asks before it downloads
  [public standings](docs/league.md#global-board) from tokscale.ai,
  viberank.app and clawdboard.ai.
- **The vendor's own tool does the asking.** Claude Code, Codex, Grok Build
  and Antigravity can report their own usage. Point the collector at the tool
  and it reads the answer; the tool keeps its sign-in and renews it. Without
  the Codex tool, the collector reads the sign-in Codex stored, never writes
  to it, and sends it only to OpenAI. There is no sign-in screen here, and
  reading your usage sends no prompt, so it costs no quota.
- **Keys stay in files you own**, outside the repository and with mode
  `0600`: `~/.usage-hub/env`, or `~/.usage-hub/desktop-connections.json` for
  a key typed into the macOS app. Credentials are never written to the
  browser, logs, or history database.
- **Session logs are read for numbers only.** The Codex/Claude Code parsers
  keep token counters, model names, and session-relationship metadata — the
  text of prompts and responses is never stored, exported, or displayed
  (`collector/session-log-estimate.mjs`, `collector/claude-session-log.mjs`).
- **Cloud sync is off unless you turn it on**, and the hosted ingest accepts
  a strict field allowlist: numeric usage, reset times, and display metadata
  only. It has no field for OAuth tokens, API keys, hostnames, file paths,
  prompts, or raw logs (`lib/remote-usage.ts`, enforced by tests), and local
  paths and email addresses are taken out of error messages before they are
  sent (`collector/outbound-snapshot.mjs`).

## Quick start

For the published package, use macOS or Linux with Node.js 22.13 or newer.
Run these commands in a terminal.

```bash
node --version
npx ai-usage-hub@latest
```

The terminal prints the dashboard URL and opens <http://localhost:3000>.
Leave it running while you use the page. Press **Ctrl-C** to stop. Use
`npx ai-usage-hub@latest --no-open` to open the page yourself. If port 3000
is busy, try `PORT=3100 npx ai-usage-hub@latest`. The collector uses
`127.0.0.1:4317` by default (override with `USAGE_HUB_PORT` if another tool
uses 4317; the local web server passes that port through automatically).
Check live quotas or inspect local health from any terminal with
`npx ai-usage-hub status [--json]` and `npx ai-usage-hub doctor [--json]`.

<img src="docs/images/web-dashboard.png" alt="The web dashboard: a line of sources, today's token totals, and a card per subscription with a ring for the week and a bar for each limit" width="880">

*The web dashboard, on made-up data.*

### Run from source

Use Node.js 22.19+ for the locked build tools. Version 24.x is a good
choice. Quit an existing collector first, including the one in the Mac app.

```bash
git clone https://github.com/0xBigotry7/ai-usage-dashboard.git
cd ai-usage-dashboard
npm ci
npm run local
```

Open <http://localhost:3000>. A signed-in Codex CLI or existing Claude Code
logs can supply the first readings. Claude Code starts with token counts.
For its plan limits, [choose the executable](docs/configuration.md#subscription-quota-opt-in).
See [first run, updates and removal](docs/configuration.md#first-run-updates-and-removal)
if the page stays empty or you already have a Mac app installed.

Optional providers take one command each — no clone needed:

```bash
npx ai-usage-hub configure kimi                 # Kimi Code API key
npx ai-usage-hub configure openai-api           # or openrouter / deepseek / opencode-go / github-copilot
```

From a source checkout, `npm run configure:kimi` and
`npm run configure:provider -- openai-api` run the same flows.

## The macOS app

```bash
npx ai-usage-hub@latest menubar   # Apple silicon, macOS 14+
```

The command opens an existing copy in `/Applications` if present. Otherwise it
installs or upgrades the copy in `~/Applications`. The downloadable app is
ad-hoc signed. Review the [signing notes](docs/macos-release.md) before first
launch. The web dashboard works on Intel Macs too.

To build for your own Mac, use the source checkout above with a Swift
toolchain and the macOS SDK.

```bash
npm run build:menubar
open "dist/AI Usage Dashboard Menu Bar.app"
```

The app brings its own collector and starts it for you. It needs macOS 14 or
later and Node.js 22.13+ (Homebrew, nvm, mise, asdf, and fnm installs are all
found; `USAGE_HUB_NODE` overrides). Move it to `/Applications` and turn on
**General › Launch at login** to keep it around. You don't need an Apple
Developer membership to build and use it; builds are ad-hoc signed, so read
[macOS packaging and signing](docs/macos-release.md) before handing one to
someone else.

From a checkout, `npm run menubar -- --demo` opens an offline walkthrough
using synthetic readings. It needs no account or running collector.

### NextNextReset and time markers

The dot on each ring shows the allowance that would remain at an even pace.
Hover to compare. Halfway through a week, 40% remaining means you have used
10 percentage points more than an even pace. Hide the dots under **Settings ›
Appearance › Show time markers on quota rings**. In the browser use
**Manage › Time markers on rings**. A day-only reading cannot place a dot
on the clock. A nominal monthly span has an approximation sign until both
billing boundaries are known.

[**NextReset**](apps/macos-menu-bar/README.md#nextreset) shows upcoming account deadlines and recoveries observed
on this Mac over the past 30 days. It works with local history alone.
**Settings › General › Reset news and forecasts** is off by default. When
enabled, the app requests a [shared public feed](worker/resets/README.md)
about every five minutes while collecting. The service sees your IP address.
It receives no account, usage or credentials. Platform forecasts cover the
next 24 or 48 hours. Your own countdown still follows the provider reading.

A gold diamond marks a corroborated Codex announcement with a score of 90%
or higher and a deadline within 48 hours, before your normal weekly reset.
That score describes the announcement. A confirmed early recovery clears
the marker for that account alone. The marker also disappears when the
deadline passes, the feed becomes unavailable or a public observation arrives.
Check the account reading before assuming the allowance has returned.

Try `npm run menubar -- --demo --demo-reset-feed` for a simulated feed.
The [changelog](CHANGELOG.md) lists what is available in published versions.

### Cards that show what will stop you

A ring is one limit that can stop your work, and it shows what is *left*. A
plan with a weekly and a five-hour limit gets two rings. When a limit passes
the alert line, its ring turns red. Below the dial, a bar counts down to the
next reset.

- Click a ring or a line to choose which reset the bar counts down to.
- Drag the lines into the order you care about: the first one gets the big
  number and the main dial.
- Press and hold a card to move it.
- Dots at the foot of a card switch between dial arrangements.
- Balances you top up, such as DeepSeek or OpenRouter, sit in a strip of
  their own with an estimate of the days left. They never pretend to be a
  percentage.

### A panel under the notch

<img src="docs/images/notch-panel.png" alt="The notch panel, open: five cards in a row on black, with a pay-as-you-go balance below" width="880">

Rest the pointer on the notch and every card drops down, over full-screen
apps too. Closed, the panel can show your plans in turn on either side of the
notch. A screen without a notch has its own setting. The panel is off until
you choose **Other places › Notch panel**.

### A page for every source

<img src="docs/images/source-detail.png" alt="The Claude Code page: its rings, each limit with its reset time, a seven-day trend, and today's tokens" width="880">

The window lists its pages down the side: the overview, each source,
pay-as-you-go balances, token usage, history, reset calendar, and the settings. A source's page
has every limit, the pace you are on, the trend over a day, a week or a month,
and the tokens recorded on this Mac.

<details>
<summary>The history page</summary>

<img src="docs/images/history.png" alt="The history page: one chart per source with a line for each limit and the alert line" width="880">

</details>

### And the rest

- **Several accounts of one service** share a stack of cards, each read
  through its own sign-in folder or key. See
  [several accounts of one source](docs/configuration.md#several-accounts-of-one-source).
- **A desktop widget** in three sizes, and **menu bar icons** with a popover
  for those who want them.
- **Eight languages**: English, Simplified and Traditional Chinese, Japanese,
  Korean, Arabic (laid out right to left), Spanish, and French. The app
  follows the system or your own choice, in light and dark.
- **Quota methods per source**: read local data only, ask the account, or
  prefer local data and ask when it is old. See
  [choose a quota method](apps/macos-menu-bar/README.md#choose-a-quota-method).
- **Updates on your terms**: a reminder, automatic installation, or only when
  you ask. A copy you built yourself never installs one on its own.
- **A switch that stops it.** One click at the foot of the sidebar stops the
  collector the app runs, and the app reads nothing until you turn it on again.

The [macOS guide](apps/macos-menu-bar/README.md) covers each of these.

## BurnBoard

An optional page that turns your token counts into a report you can compare.
It is off until you turn it on: under **Settings › General** in the Mac app, or
under **Manage** on the web.

- **Your own totals.** It reads the Codex, Claude Code, Kimi Code and
  Antigravity CLI logs on this machine, compressed Codex logs included, and
  shows token totals, cache included, by source or model over any UTC range.
  Daily counters [stay on this machine](docs/league.md#local-history) after
  the logs rotate. Reports from your other devices can be imported, and cards
  saved as PNG, with one of 24 [titles](docs/league.md#titles) for how the
  period was worked.
- **Global board, read-only.** If you agree, the League downloads the public
  standings of Tokscale, Viberank and clawdboard once a day and shows where
  your month would stand among them. It is an estimate made on your computer.
  The sites see your IP address and receive no usage.
  Pause it under **Download settings**. The model catalog works offline.
- **Taking part is a separate choice.**
  [Community standings](https://league-api.sailinglabs.ai/) are read-only by
  default. A public alias, an invitation-only circle and a score submission
  are each chosen on their own, and every submission is shown to you before it
  is sent.
- **Seasons and cards.** Daily and monthly seasons keep your local rank
  history and Top 1%, 5% and 10% badges. A challenge card carries a QR code to
  the installation guide, so a friend can compare locally without sending a
  score.

[BurnBoard](docs/league.md) has the details, the
[data credits and what others can see](docs/league.md#explore-league).

---

# Details

## How the numbers are kept honest

Four concepts stay separate and labeled — they are never silently mixed:

- **quota** — the percentage and reset time a provider reports;
- **official API usage** — exact tokens/credits from a documented billing
  endpoint;
- **observed tokens** — counters read from local CLI session logs;
- **token equivalent** — your own configured capacity × quota percentage.

The overview shows three independent layers (recorded today, recorded this
subscription cycle, quota conversion). A provider with no observed source
shows as unavailable rather than a fabricated zero, and estimated reset
times are labeled as estimates.

## Supported sources

| Source | Limits come from | Usage shown | Who holds the sign-in |
| --- | --- | --- | --- |
| OpenAI Codex | `codex app-server`; otherwise the stored CLI sign-in | Local session logs; optional quota conversion | The Codex CLI. Its files are read, never written |
| Claude Code | Claude Code's own `get_usage` request, once you [choose the executable](docs/configuration.md#subscription-quota-opt-in). The Fable weekly limit is read with it and drawn on the same card | Local session logs, today and the last 7 days | Claude Code |
| Grok Build | The `grok` command-line tool | — | The Grok CLI |
| Antigravity | `agy usage` | — | The Antigravity CLI |
| Kimi Code | API key, or an unexpired CLI session | Optional quota conversion | Your key, in a `0600` file |
| OpenCode Go | [Documented usage endpoint](https://opencode.ai/docs/console/go/) | — | Your key, in a `0600` file |
| GitHub Copilot | Documented AI Credits billing endpoint | Monthly credits, against a limit you set | A fine-grained token with `Plan: read` |
| OpenRouter | Documented current-key endpoint | Spend, limit and reset period of the key | Your key, in a `0600` file |
| DeepSeek API | Documented balance endpoint | Balance only; no invented window | Your key, in a `0600` file |
| OpenAI API | — | Exact seven-day tokens and requests per model | An organization admin key, in a `0600` file |
| Meta Muse | Figures you type into a form at `/muse` | — | None |
| Custom snapshot | Any collector that emits the normalized schema | Any normalized method | Hosted ingest accepts only a strict field allowlist |

Codex and Kimi quota endpoints are used by official clients but are not
documented as stable third-party APIs, and the usage requests of the
command-line tools can change with the tools. A source that stops answering
says so on its card; an old reading is never shown as a current one. See
[Security and limitations](docs/security.md).

Codex, Claude Code, Grok Build, Antigravity and Kimi Code can also be read
from what is already on this machine, without asking the account. See
[choose a quota method](apps/macos-menu-bar/README.md#choose-a-quota-method).

## Token and usage methods

**Official API usage.** OpenAI Organization Usage returns exact token and
request totals grouped by model. GitHub reports AI Credits, OpenRouter
reports key spend, and DeepSeek reports account balance. These values are
never converted into subscription quota.

**Quota conversion.** `estimated tokens = weekly used percentage ×
configured weekly capacity`. There is no built-in capacity — without your
calibration the dashboard shows the percentage alone:

```bash
npx ai-usage-hub configure capacity kimi 10000000   # or codex; pass "clear" to remove
npm run configure:capacity -- kimi 10000000         # same, from a source checkout
```

**Local CLI logs.** The Codex and Claude Code adapters take only token
counters, model names, and session-relationship metadata from local JSONL
files — never the text of prompts or responses. Codex logs running totals, so
its counters are accumulated as deltas; when a fork or resumed session replays
an ancestor's history, the matching prefix is removed so child-agent work never
multiplies parent usage. Claude Code logs usage per message, and a message
logged twice counts once.
`totalTokens = inputTokens + outputTokens`; cached input and reasoning
output are labeled subsets, not added twice. This method covers this
machine only. Disable with `USAGE_HUB_CODEX_LOG_ESTIMATE=off` or
`USAGE_HUB_CLAUDE_LOG_ESTIMATE=off`.

## How the macOS app keeps up

The app reads its own collector every 60 seconds. The collector asks each
source once every five minutes at most. A request that fails gets one more try
after three seconds, unless the vendor answered HTTP 429, then waits that grow
from 2 to 30 minutes. A request that
gets no answer while the Mac is asleep or has just woken doesn't count, and a
wake ends the wait an unanswered request left behind. An HTTP 429 or 5xx from
the vendor is an answer: the wait after it runs its full length. A command-line
tool passes no such status on, so the wait of a source read through one ends at
a wake as well. If the collector dies, the app starts it again.

A pace projection appears only when a limit has a real length and reset time.
Notifications are opt-in, use the alert line you set, and fire once per limit
and cycle. The pace projection and the alerts were adapted from ideas in
CodexBar; see [attribution](docs/attribution.md#codexbar-implementation-review).

## External always-on display

`/display` fits 480×320 and 800×480 without scrolling, pages automatically
every eight seconds, and offers fullscreen plus Screen Wake Lock controls.
See [External display and kiosk setup](docs/external-display.md).

## Optional hosted dashboard

Deploy to Cloudflare Workers + D1: collectors push sanitized snapshots
through a bearer-protected ingest endpoint; viewers use a separate access
code. The hosted schema accepts numeric usage and display metadata only; it has
no field for OAuth tokens, API keys, hostnames, file paths, prompts, or raw logs.
See [Configuration and deployment](docs/configuration.md).

## Adding providers

Local adapters register in `collector/providers/index.mjs` and return one
normalized provider object; every surface stays provider-agnostic. Read
[Provider development](docs/provider-development.md) first — new adapters
should add a trustworthy capability, not just a logo.

## Project map

```text
app/                  Dashboard and hosted API routes
app/display/          Always-on external display route
collector/providers/  Local provider adapters and registry
collector/league/     BurnBoard: local reports, public standings
collector/            History and token estimators
lib/                  Snapshot sanitization and viewer authentication
db/ + drizzle/        D1 schema and migration
worker/               Cloudflare Worker entry point
worker/resets/        Optional public reset feed, deployed separately
league/               Optional service behind the League's community standings
bin/                  The `ai-usage-hub` command
scripts/              Local configuration and build scripts
apps/macos-menu-bar/  Native macOS app: window, notch panel, popover
apps/macos-widget/    Desktop widget
tests/                Normalization, estimation, security, and render tests
```

## Documentation

- [The macOS app, page by page](apps/macos-menu-bar/README.md)
- [BurnBoard](docs/league.md)
- [Architecture and data flow](docs/architecture.md)
- [Reset detection, forecasts and data credits](docs/architecture.md#account-resets-and-public-forecasts)
- [External display and kiosk setup](docs/external-display.md)
- [macOS packaging, signing, and Homebrew](docs/macos-release.md)
- [Configuration and Cloudflare deployment](docs/configuration.md)
- [Provider development](docs/provider-development.md)
- [Security model and limitations](docs/security.md)
- [Attribution and provenance](docs/attribution.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)
- [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## Status and trademarks

An early open-source project with deliberately honest gaps: missing quota
windows stay visibly missing. Bundled provider artwork comes from
[`@lobehub/icons-static-svg` 1.94.0](https://github.com/lobehub/lobe-icons)
(MIT), stored locally. Product names and logos belong to their owners.
BurnRings is not affiliated with OpenAI, Anthropic, xAI, Google,
Meta, Moonshot AI, DeepSeek, OpenRouter, OpenCode, GitHub, Cloudflare,
CodexBar, Lobe Icons, ccusage, Tokscale, Viberank, clawdboard, SI Resets,
AI Resets, or codex-reset.com.

## License

[MIT](LICENSE)
