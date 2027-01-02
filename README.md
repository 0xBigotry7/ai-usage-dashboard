<div align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="BurnRings" />

  <h1>BurnRings</h1>

  <h3>Hit an AI limit mid-task, with no warning?</h3>

  <p>You pay for several AI plans and still can't say what each has left, or when it resets.<br />
  <strong>BurnRings is a local meter that shows both for every plan</strong>, in your Mac menu bar, the notch or a browser.</p>

  <p><sub><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></sub></p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/overview-light.png">
    <img src="docs/images/menu-bar-overview.png" alt="BurnRings macOS window: sidebar of AI sources and Liquid Glass cards showing quota rings, Pace Beads, reset countdowns, and pay-as-you-go balances" width="880">
  </picture>
  <br />
  <sub><em>BurnRings macOS app running in offline demo mode (synthetic data).</em></sub>
</p>

- **See the wall before you hit it.** One ring per limit shows what is left, and the card warns you at the alert line you set. The Mac app can also notify you.
- **Know when it comes back.** A reset countdown on every plan, and one calendar of upcoming resets.
- **Read-only, with one exception.** If Claude Code has no status line yet, the Mac app [adds one line to its settings](docs/configuration.md#claude-keep-current), so that the Claude ring stays current, and **Undo** under **Sources** takes the line out at any time. BurnRings is not a proxy or a gateway: it never sits between your tools and the model. No telemetry. Prompt text is never stored or uploaded, and you can [inspect what would leave your Mac](#privacy--verifiable-trust).

Works with **Claude Code, OpenAI Codex, Grok Build, Antigravity, Kimi Code, GitHub Copilot, OpenCode Go** and pay-as-you-go balances ([full list](#supported-sources)).

```bash
curl -fsSL https://burnrings.com/install.sh | sh
```

The app opens in a window. The menu bar icons and the notch panel are off at first: turn them on under **Settings › Display**.

<sub>Needs an Apple-silicon Mac and macOS 14+, nothing else. With Node.js 22.13+ installed, `npx burnrings@latest menubar` gets the same app. On Linux or another Mac, `npx burnrings@latest` opens the same rings in your browser ([Quick Start](#quick-start)). Free, MIT, and ad-hoc signed for now ([signing notes](docs/macos-release.md)).</sub>

<div align="center">
  <p>
    <a href="https://github.com/0xBigotry7/burnrings/actions/workflows/ci.yml"><img src="https://github.com/0xBigotry7/burnrings/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/0xBigotry7/burnrings/releases"><img src="https://img.shields.io/github/v/release/0xBigotry7/burnrings" alt="Release" /></a>
    <a href="https://www.npmjs.com/package/burnrings"><img src="https://img.shields.io/npm/v/burnrings?label=npm" alt="npm" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="package.json"><img src="https://img.shields.io/badge/Node.js-22.13%2B-5FA04E.svg" alt="Node.js 22.13+" /></a>
    <a href="apps/macos-menu-bar/README.md"><img src="https://img.shields.io/badge/macOS-14%2B-111111.svg" alt="macOS 14+" /></a>
  </p>

  <p><sub>
    <a href="https://burnrings.com">Website</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#the-macos-app">macOS App</a> ·
    <a href="#privacy--verifiable-trust">Privacy &amp; Trust</a> ·
    <a href="#burnboard">BurnBoard</a> ·
    <a href="#nextreset">NextReset</a> ·
    <a href="#supported-sources">Sources</a> ·
    <a href="#documentation">Docs</a>
    <br />Formerly <strong>AI Usage Dashboard</strong>.
  </sub></p>
</div>

---

## Why BurnRings

Every AI coding tool hides its quota in a different CLI, dashboard, or billing tab. **BurnRings** reads supported sources on your computer and renders one honest, real-time view across three surfaces:

- **Native macOS App (macOS 14+, Apple Silicon)** — SwiftUI window with **NextReset** calendar, **BurnBoard** view, a hover-reveal **Notch Panel**, a menu bar popover, and 3 desktop widgets, in **8 languages** with **System / Light / Dark** appearance switching.
- **Browser Dashboard (`localhost:3000`)** — quota rings, pace markers, reset countdowns, balances, layered token views, and multi-day history trends on macOS & Linux.
- **Always-On Display (`/display`)** — zero-scroll kiosk view built for 480×320 and 800×480 desk displays next to your monitor.

Out of the box it supports **OpenAI Codex, Claude Code, Grok Build, Antigravity, Kimi Code, OpenCode Go, GitHub Copilot, OpenAI API, OpenRouter, and DeepSeek**, plus a manual **Meta Muse** card and a documented snapshot schema for custom providers.

### Highlights

- **Quota Rings & Pace Bead** — each ring shows what is *left* before you hit a wall; the white bead marks where an even burn pace would sit right now.
- **Local history** keeps detailed readings for 31 days, then compacts older data into hourly samples. Optional daily BurnBoard counters are stored separately.
- **Privacy controls** let you choose network access, inspect the next sync payload and pause uploads. Run `npx burnrings inspect-outbound` to see the same preview from a terminal.
- **Multi-device sync** starts when you sign in: one total for all your devices on the Overview and the rings of your other Macs, with one switch to pause. Sign in with GitHub, Google, email or a recovery code.
- **BurnBoard** — cache-inclusive token reports, 24 period titles, read-only global benchmarks (Tokscale, Viberank, clawdboard), optional community rankings & private circles, styled in both **Daylight Liquid Glass** and **Dark** themes.
- **NextReset** — upcoming reset deadlines, 30-day local early-recovery tracking, and opt-in official reset announcements with restrained amber-dot alerts.

---

## Quick Start

### 1. Native macOS App (Recommended on Apple Silicon)

Requires **macOS 14+**. One line installs the app and opens it, with or without Node.js on the Mac:

```bash
curl -fsSL https://burnrings.com/install.sh | sh
```

That address serves a copy of [`install.sh`](install.sh). The script downloads the latest release, checks its SHA-256 and puts the app in `/Applications` (or `~/Applications`). To remove it and its Node.js, press **Undo** under **Sources** if the line in Claude Code is on, then run `curl -fsSL https://burnrings.com/install.sh | sh -s -- --uninstall` (add `--purge` to delete settings and history too).

With Node.js 22.13+ on the Mac, this gets the same app:

```bash
npx burnrings@latest menubar
```

It opens an existing copy in `/Applications`, or installs/updates BurnRings into `~/Applications`. You can also download the `.zip` directly from [GitHub Releases](https://github.com/0xBigotry7/burnrings/releases). Prebuilt releases are ad-hoc signed, so macOS blocks the first start of a downloaded copy; [these clicks](apps/macos-menu-bar/README.md#download-the-app) allow it.

However the app was installed, it needs Node.js to read your usage. If the Mac has none, or an older one, the app downloads the official Node.js 24 from nodejs.org at its first start (28 MB), checks its SHA-256 and keeps it in `~/.usage-hub/node` for itself: no click, no password, no change to your `PATH` or shell profile. Overview shows how far it is. In **Local Only**, or without a network, a button asks first. A Node.js 22.13+ of your own is always used instead, also when you install it later.

**First launch.** There is nothing to set up. BurnRings [finds the tools already signed in on this Mac](docs/configuration.md#automatic-discovery), reads what they left on disk, and asks their vendors only for your quota. Each ring appears as soon as it is read. Two rings update only when you open their tool:

- **Claude Code.** BurnRings never asks Claude by itself. The ring shows the figures Claude Code last saved, and opening `/usage` there saves new ones. After 45 minutes the card is marked as old. If Claude Code has no status line yet, the Mac app adds one, so that it [hands over its limits](docs/configuration.md#claude-keep-current) while you use it in a terminal. The app says so and has **Undo**. With a status line of your own, or without the app, you decide.
- **Kimi Code.** Its sign-in often runs out within minutes of closing it, and BurnRings does not renew it. The last figures stay, with their time, until you open Kimi Code again.

The app starts in **Local + Live Feeds**, and Overview says so. To stop asking vendors, turn a source off in **Sources**, turn off **Allow provider queries**, or choose **Local Only** in **Settings › Sync & Privacy**. Choices you made before an update are kept. For the default AGY and Grok accounts, the official CLI can [refresh aging native readings](docs/configuration.md#grok-build-and-antigravity) shortly before they go stale. A missing reading does not mean that your login expired.

At startup, ready accounts appear while slower sources finish. The dashboard [reuses local counters](docs/configuration.md#local-log-caches) for Codex, Claude Code, Kimi Code and Antigravity across restarts. BurnBoard can reuse parsed logs without enabling saved history.

**Two Macs.** Sign in to the same BurnRings account on both Macs under **Settings › Sync & Privacy**. That is all: daily tokens, remaining quotas and prepaid balances sync from then on. Each Mac shows the other's rings, and **All my devices** on Overview adds up both. One switch pauses it, and a lost or sold computer can be [signed out from another one](docs/cloud-sync.md#remove-a-computer). You can leave BurnBoard history off, and signing in never publishes anything there. After the first sync, compatible devices download only changed days and quota hours. Macs connected with an earlier version keep their settings and are asked once about quotas. A plan used on both Macs is one card with the newer reading. Overview labels the cards of other devices. Each machine needs a fresh reading after upgrading. Only the primary local account per provider is shared. No private dashboard, SSH or shared provider credentials are needed. See [Cloud Sync](docs/cloud-sync.md) for supported versions and visibility limits.

### 2. Web Dashboard & CLI (macOS / Linux)

Requires **Node.js 22.13+**:

```bash
node --version
npx burnrings@latest
```

The CLI starts the local collector on `127.0.0.1:4317`, opens <http://localhost:3000>, and keeps running until you press **Ctrl-C**. Install globally (`npm install -g burnrings`) to expose the `burnrings` command (and legacy `ai-usage-hub` alias):

| Command | What it does |
| --- | --- |
| `npx burnrings@latest` | Launch the local collector + web dashboard (`--no-open`, `PORT=3100`, `USAGE_HUB_PORT=4317`) |
| `npx burnrings@latest menubar` | Install, upgrade, or launch the native macOS app |
| `npx burnrings status [--json]` | Print live quotas and reset timers in your terminal |
| `npx burnrings doctor [--json]` | Read-only local health and provider diagnostics |
| `npx burnrings claude-statusline [on\|off]` | [Keep the Claude ring current](docs/configuration.md#claude-keep-current) while you use Claude Code in a terminal |
| `npx burnrings inspect-outbound [--json]` | Audit the exact outbound endpoints and sanitized payloads enabled on this machine |
| `npx burnrings configure <provider>` | Configure credentials or a CLI for `kimi` `openai-api` `openrouter` `deepseek` `opencode-go` `github-copilot` `zai` `minimax` `volcengine` `alibaba` `relay` |
| `npx burnrings configure capacity <provider> <tokens>` | Calibrate weekly token capacity for quota conversion (`kimi` / `codex`, or `clear`) |

<p align="center">
  <img src="docs/images/web-dashboard.png" alt="BurnRings web dashboard showing provider quota rings, token layers, and reset countdowns" width="880">
  <br />
  <sub><em>Browser dashboard rendered on synthetic data.</em></sub>
</p>

### 3. Run or Build from Source

Use **Node.js 22.19+** (24.x recommended). Quit any running BurnRings collector first.

```bash
git clone https://github.com/0xBigotry7/burnrings.git
cd burnrings
npm ci
npm run local          # local collector + browser dashboard on http://localhost:3000
```

To build or test the macOS app from source (requires Swift toolchain + macOS SDK):

```bash
npm run menubar -- --demo                 # offline walkthrough with synthetic data (zero accounts needed)
npm run build:menubar                     # compile and bundle the macOS app
open "dist/AI Usage Dashboard Menu Bar.app"
```

> **Why is the `.app` filename still `AI Usage Dashboard Menu Bar.app`?**
> macOS displays **BurnRings** in Dock, Finder, Spotlight, and menu bar (a localized `CFBundleDisplayName`), while keeping the physical bundle filename and bundle ID unchanged so existing `v1.0.0` installations auto-update seamlessly without losing permissions or Login Items.

---

## Privacy & Verifiable Trust

BurnRings is **local-first**: readings and history stay on your computer unless you use Cloud Sync, and a sign-in or key goes only to its own vendor. The Mac app starts in **Local + Live Feeds** without asking first. Switch anytime under **Settings › Sync & Privacy**:

| Mode | What it enables | What leaves your Mac |
| --- | --- | --- |
| **Local Only** | Local files, logs, history and reset times | No external requests from the managed collector or automatic update checks |
| **Local + Live Feeds** (on first launch) | Your quotas, asked of the vendors of the tools found here; update checks; optional public resets and read-only comparisons | A vendor gets its own sign-in or key back, and nothing about the others. Public requests reveal your IP. No personal cloud sync or ranking submissions |
| **Cloud Sync & BurnBoard** | Sign-in, device sync from sign-in until paused, optional rankings and circles | Device label and selected usage data. Publishing has a separate control |

In both online modes, the vendors of the tools found here and of the sources you configured receive quota requests. Disable **Allow provider queries** in **Settings › Sync & Privacy** to stop these requests. Leaving cloud mode stops automatic sync, quota sharing and ranking publication. It does not delete previous uploads. A standalone CLI with no Mac policy looks for the same tools and can contact vendors. `USAGE_HUB_AUTO_DISCOVERY=0` stops the looking. See [configuration](docs/configuration.md).

- **Outbound preview.** Use **Settings › Sync & Privacy › Inspect outbound data** or `npx burnrings inspect-outbound --json` to review the sync destination, payload sample and batch sizes. The inspector does not intercept other applications or every vendor request.
- **Loopback-only collector.** Binds `127.0.0.1:4317`, rejects non-loopback `Host` headers, and enforces `Origin` / `Sec-Fetch-Site` checks (`collector/server.mjs`). No telemetry, no analytics. *(Note: the local HTTP API has no password; review [network boundaries](docs/security.md#network-boundaries) before running on a shared multi-user machine.)*
- **Sign-ins stay with their tools.** Grok Build, Antigravity and OpenCode are asked through their own command lines, which are told not to update themselves meanwhile. The sign-ins of Codex and Kimi Code and the Go key saved in OpenCode are read where those tools keep them and sent only to their own vendor, the Go key only if OpenCode can't report the plan itself. BurnRings never renews, rewrites, copies or uploads them. No prompt is sent and no quota is spent. Claude's sign-in is used only if you [choose that](docs/configuration.md#subscription-quota-opt-in).
- **Local keys.** Optional keys are stored in owner-only files outside the repo. Only the configured provider receives its credentials. Keep `~/.usage-hub/env`, `desktop-connections.json` and `cloud-sync.json` private.
- **Logs are read for numbers only.** Codex and Claude Code JSONL parsers extract token counters, model names, and session lineage only — prompt and response text is never stored, displayed, or uploaded (`collector/session-log-estimate.mjs`, `collector/claude-session-log.mjs`).
- **Strict cloud sync allowlist.** Hosted ingest accepts only numeric usage, reset times, and display metadata (`lib/remote-usage.ts`, enforced by unit tests), and strips local paths and email addresses from error strings (`collector/outbound-snapshot.mjs`).

---

## The macOS App

The macOS app bundles its own collector, restarts it automatically if it exits, and supports **System**, **Light**, and **Dark** appearances across every window and web surface.

### Cards Built Around What Can Stop You

Each ring represents one active limit and shows **remaining allowance**. Plans with both weekly and 5-hour windows draw concentric rings. A ring keeps its plan's color. When a window crosses your alert threshold, its number turns red with a warning sign, and a line on the card says whether the plan lasts until its reset.

- Click a ring or row to choose which reset timer the bottom bar tracks.
- Drag rows to reorder priority — the top limit drives the big readout and primary ring.
- Press and hold a card to rearrange your overview; use the card footer dots to switch dial layouts.
- Pay-as-you-go balances (DeepSeek, OpenRouter) sit in their own strip with estimated days remaining instead of a fabricated percentage.

### Hover-Reveal Notch Panel

<p align="center">
  <img src="docs/images/notch-panel.png" alt="BurnRings notch panel hovering open with five quota cards and pay-as-you-go balance" width="880">
</p>

Rest your pointer on the MacBook notch to drop every card down smoothly — even over full-screen apps. When closed, the panel can rotate active plans on either side of the notch. Non-notch displays have their own placement setting. It is off at first: turn it on under **Settings › Display › Menu Bar & Notch**.

### Per-Source Detail, Token Usage & History

<p align="center">
  <img src="docs/images/source-detail.png" alt="Claude Code detail page showing quota rings, reset countdowns, where the card appears, and the 7-day trend" width="880">
</p>

The sidebar gives dedicated views for **Overview**, every **Source**, **Pay-as-you-go**, **History**, **NextReset**, **BurnBoard**, and **Settings**.

<details>
<summary>View the History page screenshot</summary>

<img src="docs/images/history.png" alt="BurnRings History page showing multi-day quota curves and alert lines per provider" width="880">

</details>

### More Native Details

- **Multiple accounts per provider** — BurnRings detects common separate Codex homes. On Mac, rename and group accounts in the sidebar, choose where each card appears, and reorder the cards under **Display → Card order**. You can also specify CLI folders or API keys ([guide](docs/configuration.md#several-accounts-of-one-source)).
- **Desktop Widgets & Menu Bar Popover** — small, medium, and large macOS widgets with rings and provider marks, plus optional menu bar icons.
- **Eight Languages** — English, Simplified Chinese, Traditional Chinese, Japanese, Korean, Arabic (full RTL), Spanish, and French.
- **Per-Source Collection Methods** — Local-only passive reads, active account queries, or local-first with refresh on staleness ([guide](apps/macos-menu-bar/README.md#choose-a-quota-method)).
- **One-Click Updates** — get notified when a new GitHub Release drops, install with one click, auto-update, or stay manual-only. Self-built copies never self-replace.
- **Master Pause Switch** — one toggle in the sidebar footer halts all local collection immediately.

See the complete [macOS App Guide](apps/macos-menu-bar/README.md) for every feature.

---

## NextReset

**NextReset** tracks upcoming account reset deadlines and early quota recoveries observed locally over the past 30 days — working 100% offline by default.

- **Pace Bead on every ring.** The bead shows where an even pace across the window should be; hover to read the exact ahead/behind delta. Toggle under **Settings › Display › Show time markers on quota rings** (or **Manage › Time markers on rings** on web).
- **Opt-in Reset News & Weighted Forecasts.** Enable **Settings › Sync & Privacy › Reset news and forecasts** to subscribe to the [shared public feed](worker/resets/README.md) (~5-minute poll; receives no account, usage, or credentials).
- **Official Signal Priority & Restrained Alerts.** Corroborated official announcements (such as verified Codex reset notices) carry high confidence and surface a gold diamond marker + quiet amber dot / one-time banner — never noisy popups. Early recovery on your own account automatically clears the marker.

Try the simulated feed offline with `npm run menubar -- --demo --demo-reset-feed`.

---

## BurnBoard

Open **BurnBoard** from the Mac sidebar or web dashboard. To show it, use **Settings › Sync & Privacy** in an online mode on Mac, or **Manage** on the web.

| Tab | What you can do |
| --- | --- |
| **My usage** | Compare periods by your own calendar, review daily records and select a model to check its prices and capabilities in the bundled catalog. |
| **Leaderboards** | Start with **This month**. With public downloads enabled, **Today**, **This month** and **Last month** use Tokscale snapshots. **This week** automatically loads all pages from Monday UTC through today. All four periods support a local trial rank and **Near me** on a complete snapshot. Select a handle to open its [public profile](docs/league.md#tokscale-public-standings). |
| **My circles** | Create or join a circle to start automatic ranking. Two scores unlock the comparison. You can pause updates or withdraw a score. |

BurnBoard reads selected local logs on open. With daily counters saved, the last completed report appears while usage updates in the background. The picker lists tools with local sessions or retained counts. Use **Add source** for other supported tools.

- **Private rankings.** My usage, trial ranks and automatic circle scores include eligible synced sessions when available. Each circle with automatic updates receives exact deduplicated totals for today and this month in UTC, with no minimum usage. On Mac, keep the app running with **Cloud Sync** enabled. Existing memberships retain their settings. [Circle privacy and update timing](docs/league.md#circles-and-open-league)
- **Achievements and cards.** Select any of the 37 badges to rotate its line art in 3D. Share cards use the same designs in three PNG formats and support [24 titles](docs/league.md#titles). Fully priced reports can include API-equivalent value and net cache savings. Fees and payback multiples stay private.
- **Global board.** Opt in to download daily standings from **Tokscale**, **Viberank** and **clawdboard**. BurnBoard estimates your monthly percentile locally without sending these sites your usage.
- **Cloud and community.** New sign-ins automatically sync daily Overview counters and remaining quotas. Existing sync preferences are preserved. Joining loads the community standings automatically. Enabling automatic publication starts a sync and can post rounded totals to [BurnBoard](https://burnboard.burnrings.com/) on that and later syncs.
- **Seasons & Challenge Cards.** Daily and monthly seasons keep local rank history and Top 1% / 5% / 10% badges, with QR challenge cards friends can compare locally.

Read [docs/league.md](docs/league.md) and [docs/cloud-sync.md](docs/cloud-sync.md) for architecture and privacy details.

---

## Supported Sources

Four concepts are **always kept separate and labeled** — never silently mixed: **quota** (vendor percentage & reset), **official API usage** (billing endpoint exact numbers), **observed tokens** (local CLI logs), and **token equivalent** (your configured capacity × quota %).

| Source | Limits come from | Usage shown | Who holds sign-in |
| --- | --- | --- | --- |
| **OpenAI Codex** | `codex app-server`, or stored CLI auth | Local session logs; optional quota conversion | Codex CLI (read-only) |
| **Claude Code** | [Figures Claude Code saved for itself](docs/configuration.md#claude-saved-usage); live `get_usage` is [opt-in](docs/configuration.md#subscription-quota-opt-in). Both include the Fable weekly limit | Local session logs (available logs) | Claude Code CLI |
| **Grok Build** | `grok` CLI, found automatically, or [Grok Bot weekly cache on macOS](docs/configuration.md#passive-grok-bot) | Local session records | Grok CLI or Grok Bot |
| **Antigravity** | `agy usage`, found automatically, or the [AGY status line](docs/configuration.md#passive-antigravity) for Gemini | Local session logs | Antigravity CLI |
| **Kimi Code** | CLI sign-in, with its [last figures](docs/configuration.md#kimi-code) once it has run out; or an API key | Local logs; optional quota conversion | Kimi CLI (read-only) or your key (`0600` file) |
| **OpenCode Go** | OpenCode's own usage limits, or the [documented usage endpoint](https://opencode.ai/docs/console/go/) | [Go plan use in local OpenCode logs](docs/configuration.md#opencode-local-logs) | Managed by OpenCode, OpenCode's saved key (read-only), or your key (`0600` file) |
| **GitHub Copilot** | Documented AI Credits billing endpoint | Monthly credits vs configured cap | Fine-grained token (`Plan: read`) |
| **OpenRouter** | Documented current-key endpoint | Spend, limit, and reset period | Your key (`0600` file) |
| **DeepSeek API** | Documented balance endpoint | Balance only (no invented window) | Your key (`0600` file) |
| **OpenAI API** | — | Exact 7-day tokens & requests per model | Org admin key (`0600` file) |
| **Z.AI / MiniMax** | Configured coding plan or API | Plan windows or account balance | Provider key |
| **Volcengine Ark / Alibaba Bailian** | Configured account API or official CLI | Available plan quotas | Provider credentials or CLI |
| **Relay** | Operator endpoint you select | Reported credit or balance | Relay credentials |
| **ZCode** | Local v2 usage ledger | Local BurnBoard token totals | No sign-in to BurnRings |
| **OpenCode / Gemini CLI (legacy) / Qwen Code / Command Code / MiniMax Code** | Local session logs | Observed tokens only | No sign-in to BurnRings |
| **Magpie** (detection only) | — | Not read yet: `burnrings doctor` reports that a Magpie usage log exists and how many lines it has | No sign-in; key and login files are never opened |
| **Meta Muse** | Manual entry form at `/muse` | — | None |
| **Custom Snapshot** | Any collector emitting the normalized schema | Any normalized method | Strict allowlist on hosted ingest |

> Codex and Kimi subscription quota endpoints are used by official clients rather than guaranteed stable public APIs. When any source stops answering, its card says so honestly instead of showing stale numbers as live. See [Security & Limitations](docs/security.md).

---

## Architecture & Project Map

```text
app/                  Web dashboard, BurnRings UI components, and hosted API routes
app/display/          Always-on external display (/display) for 480×320 / 800×480 screens
apps/macos-menu-bar/  Native SwiftUI macOS app (window, notch panel, popover, onboarding)
apps/macos-widget/    macOS WidgetKit desktop widgets (small / medium / large)
bin/                  CLI entrypoints (`burnrings`)
collector/            Local HTTP collector (127.0.0.1:4317), SQLite history, outbound inspector
collector/providers/  Provider adapters & shared registry
collector/league/     BurnBoard local engine, global read-only boards & web UI
league/               Optional Cloudflare Worker + D1 backend for Cloud Sync & BurnBoard
worker/               Optional self-hosted Cloudflare Dashboard Worker
worker/resets/        Optional NextReset public reset-feed Worker
lib/                  Snapshot sanitizer, allowlists, and viewer auth
scripts/              Build, signing, preview capture, and provider setup scripts
tests/                Unit, security, package verification, and built-output tests
```

### Polling, Sleep & Reliability

The macOS app reads its local collector every 60 seconds; the collector queries each upstream provider at most once every 5 minutes, with exponential backoff on HTTP 429/5xx and automatic sleep/wake recovery so suspended network calls never trigger false cooldowns. Pace projections and threshold alerts are adapted from ideas in CodexBar — see [docs/attribution.md](docs/attribution.md).

### Optional Self-Hosted Dashboard & External Display

- **Always-on desk screen:** Open `/display` for auto-paging 480×320 / 800×480 views with fullscreen and Wake Lock ([setup guide](docs/external-display.md)).
- **Self-hosted Cloudflare Worker:** Push sanitized snapshots via bearer token to your own Cloudflare Worker + D1 dashboard with a viewer access code ([deployment guide](docs/configuration.md)).
- **Adding a provider** requires checking discovery, CLI configuration, desktop fields, translations, privacy and tests. Follow the [provider guide](docs/provider-development.md).

---

## Documentation

- [macOS App Guide (page by page)](apps/macos-menu-bar/README.md) · [中文指南](apps/macos-menu-bar/README.zh-CN.md)
- [BurnBoard Rankings & Privacy](docs/league.md)
- [Cloud Sync & Passwordless Auth](docs/cloud-sync.md) · [Headless Agent](docs/headless-agent.md)
- [Contributor map](AGENTS.md) · [Design guide](DESIGN.md)
- [Architecture & Data Flow](docs/architecture.md)
- [Configuration & Cloudflare Deployment](docs/configuration.md)
- [External Display & Kiosk Setup](docs/external-display.md)
- [macOS Packaging, Signing & Homebrew](docs/macos-release.md)
- [Provider Development Contract](docs/provider-development.md)
- [Security Model & Threat Boundaries](docs/security.md) · [Security Policy](SECURITY.md)
- [Attribution & Provenance](docs/attribution.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md)
- [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

---

## Contributing & Status

Contributions are warmly welcome — especially new provider adapters with trustworthy data sources, synthetic test fixtures, accessibility & small-screen QA, and translations. Run `npm run check` (`eslint`, `tsc`, unit + built tests) and `git diff --check` before opening a PR. See [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).

Bundled provider icons come from [`@lobehub/icons-static-svg` 1.94.0](https://github.com/lobehub/lobe-icons) (MIT), stored locally. All product names and trademarks belong to their respective owners. BurnRings is not affiliated with OpenAI, Anthropic, xAI, Google, Meta, Moonshot AI, DeepSeek, OpenRouter, OpenCode, GitHub, Cloudflare, CodexBar, Lobe Icons, ccusage, Tokscale, Viberank, clawdboard, SI Resets, AI Resets, or codex-reset.com.

## License

[MIT](LICENSE)
