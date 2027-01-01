# Attribution and provenance

This project documents both direct dependencies and product inspiration.

## Product and architecture inspiration

| Project | Relationship | Code copied? | License |
| --- | --- | --- | --- |
| [CodexBar](https://github.com/steipete/CodexBar) | Interface and architecture inspiration; pace projection and quota-alert state behavior adapted to the normalized provider schema | Adapted behavior; no vendored source file | MIT |
| [Token Monitor](https://github.com/Javis603/token-monitor) | Domestic/relay quota adapters, FX currency conversion, subscription payback, live burn-rate, CSV/JSON export, and headless multi-machine agent/hub merge | Reimplemented in JS for BurnRings; MIT notice preserved | MIT |
| [Tokscale](https://github.com/junhoyeo/tokscale) (`Javis603/tokscale` @ `cd0294aa`) | Local CLI session log normalization (OpenCode, Gemini CLI, Qwen Code, Command Code) and tiered model pricing resolution | Reimplemented in JS for BurnRings; MIT notice preserved | MIT |
| [ccusage](https://github.com/ccusage/ccusage) | Demonstrates a broad, provider-neutral approach to local CLI usage analysis; a future optional adapter is on the roadmap | No | MIT |
| [Kimi Code](https://github.com/MoonshotAI/kimi-code) | Public CLI structure and behavior informed Kimi compatibility | No copied implementation | MIT |
| [vinext](https://github.com/cloudflare/vinext) | Runtime used to build the Next.js app for Cloudflare | Direct dependency | MIT |
| OpenAI Sites starter | Supplied initial full-stack scaffolding and packaging conventions | Scaffold adapted | Dependency licenses apply |

The Codex JSONL estimator in this repository was implemented specifically for
this project. Its use of explicit rollout lineage metadata before falling back
to counter heuristics was informed by CodexBar's scanner, but the JavaScript
parser and normalized output are original to this repository; no CodexBar or
ccusage parser file is vendored. The menu-bar pace projection and quota-alert
state behavior are small, schema-specific adaptations of ideas in the
MIT-licensed CodexBar sources identified below.

## CodexBar implementation review

The review below is pinned to
[CodexBar commit `cc8da27`](https://github.com/steipete/CodexBar/tree/cc8da27cec92029a6435bfee4a703a719290234e)
from 2026-07-20. Source files in that repository are MIT-licensed, copyright
2026 Peter Steinberger. “Adapt” means reimplement against this project's
smaller normalized schema.

CodexBar's reviewed implementation uses variable-length AppKit `NSStatusItem`
instances and an `NSMenu` containing SwiftUI-hosted cards. It is not a single
fixed-width `MenuBarExtra` popover. Its menu starts from a 310-point baseline,
measures native rows at runtime, and caches fitted card heights by width, text
scale, and content revision. That distinction matters: adopting the full
controller would be an architecture change, while adopting content-aware
measurement can remain a focused improvement.

| Area | CodexBar source | Reuse decision for BurnRings |
| --- | --- | --- |
| Status item and menu sizing | [`StatusItemController.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/StatusItemController.swift), [`MenuBarStatusItemPlacementPreflight.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/MenuBarStatusItemPlacementPreflight.swift), [`StatusItemController+MenuWidthCache.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/StatusItemController%2BMenuWidthCache.swift), and [`StatusItemController+MenuCardHeightCache.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/StatusItemController%2BMenuCardHeightCache.swift) | **Adapted in the macOS companion.** It now uses a native variable-width `NSStatusItem`, a stable autosave name, and a first-launch preferred position so macOS 26 does not park a crowded item under the camera housing. User Command-drag placement remains authoritative. CodexBar's full controller, menu-switcher, measurement caches, and multi-item recovery machinery were not copied. |
| Provider navigation and rows | [`StatusItemController+SwitcherViews.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/StatusItemController%2BSwitcherViews.swift), [`MenuCardView.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/MenuCardView.swift), and [`UsageMenuCardLayout.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/UsageMenuCardLayout.swift) | Reuse the information hierarchy: provider identity, independent window rows, reset/freshness detail, and a compact quota cue. Our current vertical provider cards are simpler and should remain data-driven; provider-specific branches and CodexBar's multi-row switcher are not suitable for direct copying. |
| Pace and burn-down | [`UsagePace.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarCore/UsagePace.swift) and [`BurnDownWidgetViews.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarWidget/BurnDownWidgetViews.swift) | **Adapted in the macOS companion.** The smaller implementation projects period-end use and exhaustion time from elapsed window time and observed usage. It requires a real reset time and duration, suppresses early-window forecasts, and labels the result as projected. The WidgetKit view and provider-specific historical backfill were not copied. |
| Notifications | [`AppNotifications.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/AppNotifications.swift), [`SessionQuotaNotifications.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/SessionQuotaNotifications.swift), and [`PredictivePaceWarnings.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/PredictivePaceWarnings.swift) | **Adapted in the macOS companion.** Alerts are scoped by provider, window, threshold, and reset cycle; a recovered window clears its fired state. Permission is requested only after the user enables alerts. CodexBar's startup prompt and provider-specific ownership and recovery rules were not copied. |
| Codex rollout lineage | [`CostUsageScanner.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarCore/Vendored/CostUsage/CostUsageScanner.swift) | **Concept adapted in the local collector.** The estimator reads `session_meta` relationships, loads referenced ancestors, removes a child's matching replay prefix, and then applies counter deltas to novel turns. The JavaScript parser and ancestor-sequence matcher are original to this repository; CodexBar's Swift scanner, waterline implementation, cost model, and file-discovery code were not copied. |
| Daily token totals and breakdown | [`CostUsageModels.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarCore/CostUsageModels.swift), [`CostUsageFetcher.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarCore/CostUsageFetcher.swift), [`CostUsageScanner+CacheHelpers.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarCore/Vendored/CostUsage/CostUsageScanner%2BCacheHelpers.swift), [`MenuCardView+Costs.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBar/MenuCardView%2BCosts.swift), and [`CLICostCommand.swift`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Sources/CodexBarCLI/CLICostCommand.swift) | **Information model adapted.** This dashboard now keeps “today” separate from quota pressure and preserves input, output, cached-input, reasoning-output, and model totals. Its normalized schema, web UI, and Swift rows were written for this project; no upstream daily-report or pricing implementation is vendored. |
| Signing and notarization | [`Scripts/sign-and-notarize.sh`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Scripts/sign-and-notarize.sh) and [`docs/RELEASING.md`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/docs/RELEASING.md) | Adapt the ordering and release gates: sign nested code before the app, use hardened runtime and a timestamp, submit with `notarytool`, staple, validate with `codesign` and Gatekeeper, package with `ditto`, publish checksums, then test the downloaded artifact. Do not copy identities, credentials, Sparkle keys, or CodexBar-specific helper and widget steps. |
| Homebrew | [CodexBar release workflow](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/.github/workflows/release-cli.yml) and its separate [tap cask](https://github.com/steipete/homebrew-tap/blob/986e7d59be28c2b59ea1f5fdfb5ce3a7c3d07bd8/Casks/codexbar.rb) | Follow the release-asset → checksum → tap-update sequence, but write an original cask from the official Homebrew Cask DSL. The tap repository had no license file at the reviewed commit, so its cask source is not copied. |

The menu-bar adaptations above first shipped in version 0.8.0; the daily-token
separation and replay-prefix accounting shipped in version 0.8.1. The pinned
commit, copyright, and MIT permission text are preserved in
[Third-party notices](../THIRD_PARTY_NOTICES.md). Future ports must name their
source file and commit and add focused tests for the behavior being adopted.

## Bundled provider artwork

The SVG files in `public/brands/` were sourced from
[`@lobehub/icons-static-svg` 1.94.0](https://www.npmjs.com/package/@lobehub/icons-static-svg),
part of [Lobe Icons](https://github.com/lobehub/lobe-icons), under the MIT
license. They are copied into this repository and application bundles so the
clients do not make third-party icon requests.

The set holds twelve marks: Antigravity, Claude, Codex, Cursor (worn by the Grok
Build card), DeepSeek, Gemini, GitHub, GitHub Copilot, Kimi, OpenAI, OpenCode,
and OpenRouter. `palette.json` holds the colors; a source without one there, such
as OpenRouter, keeps the color its adapter sends. Lobe Icons supplies the artwork but does not grant rights to the represented product names
or trademarks. Those remain the property of their respective owners. See
[Third-party notices](../THIRD_PARTY_NOTICES.md).

In the macOS app some marks move while the pointer rests on their card. The
motion is drawn in code for this project (`MarkMotion.swift`), modeled on what
each product shows in its own interface; only DeepSeek's swimming whale is an
invention of this project. No animation file, sprite, or code of
theirs is included. The app's own icon is drawn in code as well
(`AppIcon.swift`).

## BurnBoard

The BurnBoard page carries a vendored QR code library and reference data from
other projects. They are shipped in the npm package and the macOS app with
their notices beside them in `collector/league/atlas/`.

| Source | What is used | Where | License |
| --- | --- | --- | --- |
| [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator) 1.4.4 by Kazuhiko Arase | The library, with an ES module export added | `qr.vendor`, notice in `QR-NOTICE.txt` | MIT |
| [Tokscale](https://tokscale.ai) | Reference data it compiled | `catalog.json` | CC BY 4.0 |
| Epoch AI and LMArena | Benchmark scores, filtered to numeric ones | `catalog.json` | CC BY 4.0 |
| [models.dev](https://models.dev) | Model prices | `catalog.json` | MIT |

The Global board shows public rows of three leaderboards. None of them is
shipped with the app: the collector on the user's computer downloads them after
a yes, and every row links to the public profile it came from.

| Source | What is shown | Terms |
| --- | --- | --- |
| [Tokscale](https://tokscale.ai) | Handles and token totals | [Terms](https://tokscale.ai/terms) |
| Viberank, "AI coding usage data", <https://www.viberank.app/data> (accessed 2026-12-25) | Handles and token totals of this month | Its aggregate data is CC BY 4.0, with attribution to [viberank.app](https://www.viberank.app). It states no terms for single rows |
| [clawdboard](https://clawdboard.ai) | Handles and token totals of this month, 50 at most | [Terms](https://clawdboard.ai/terms); only its public leaderboard API is used |

`DATA-NOTICES.txt` names the Tokscale revision the data was taken from and
carries the full notices. [BurnBoard](league.md) says how the data is
refreshed.

## Public reset feed

None of the upstream reset feeds is shipped with the npm package or the macOS
app. When the user turns on **Reset news and forecasts** in the macOS app, it
polls the normalized public feed served by the separate Worker in
[`worker/resets/`](../worker/resets/README.md#evidence-and-credits), which
deduplicates primary posts, preserves forecast scope, and credits each source:

| Source | What is used | Terms |
| --- | --- | --- |
| [SI Resets](https://si-resets.com/) | Sourced reset announcements and deadlines | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [AI Resets](https://airesets.dev/) ([forecasts](https://airesets.dev/forecast/)) | Verified reset announcements and 24/48-hour forecast probabilities; 90-day empirical Antigravity reset frequency derived from verified items | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [codex-reset.com](https://codex-reset.com/) ([developers](https://codex-reset.com/developers/)) | Codex reset timeline, raw joint cadence probabilities, and 0–100 dated-commitment signal scores | Public developer feed, attributed with links to `codex-reset.com` |

## Direct dependencies

The lockfile is the authoritative version record.

| Package | Role | License |
| --- | --- | --- |
| [vinext](https://github.com/cloudflare/vinext) | Builds the Next.js app and runs it on Cloudflare; not installed with the npm package, which has no dependencies | MIT |
| [Next.js](https://github.com/vercel/next.js) | Application framework | MIT |
| [React](https://github.com/react/react) | UI runtime | MIT |
| [Drizzle ORM](https://github.com/drizzle-team/drizzle-orm) | D1 schema and queries | Apache-2.0 |
| [Cloudflare Workers SDK](https://github.com/cloudflare/workers-sdk) | Runtime plugin and deployment tooling | MIT OR Apache-2.0 |
| [Vite](https://github.com/vitejs/vite) | Build tool | MIT |

## Provider references

- [Using Codex with a ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)
- [Kimi Code repository](https://github.com/MoonshotAI/kimi-code)
- [OpenAI Organization Usage API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage)
- [OpenRouter current API key usage](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key)
- [DeepSeek user balance API](https://api-docs.deepseek.com/api/get-user-balance/)
- [OpenCode Go](https://opencode.ai/docs/console/go/)
- [Claude Code status line](https://code.claude.com/docs/en/statusline)
- [GitHub billing AI credit usage](https://docs.github.com/en/rest/billing/usage)
- [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/)

## Trademark and affiliation

BurnRings is not affiliated with, endorsed by, or sponsored by any of
the companies or projects named here, including Alibaba Cloud, Anthropic, Apple,
ByteDance, Cloudflare, Command Code, DeepSeek, GitHub, Google, LiteLLM, Meta,
MiniMax, Moonshot AI, OpenAI, OpenCode, OpenRouter, Qwen, Volcengine, xAI,
Z.AI, Zhipu AI, CodexBar, Lobe Icons, Token Monitor, ccusage, Tokscale,
Viberank, clawdboard, SI Resets, AI Resets, and codex-reset.com. Product names,
model names, logos, and trademarks belong to their respective owners. Their
inclusion identifies compatible services and does not imply endorsement.

## Token Monitor & Tokscale provenance (Wave 2)

BurnRings Wave 2 adopts design and protocol invariants from two MIT-licensed
upstream repositories, reimplemented cleanly in dependency-free Node.js ES
modules for BurnRings' architecture. Verbatim MIT license notices for both
projects are preserved in [Third-party notices](../THIRD_PARTY_NOTICES.md).

| Upstream | Copyright & License | Referenced modules | BurnRings modules |
| --- | --- | --- | --- |
| [`Javis603/token-monitor`](https://github.com/Javis603/token-monitor) | Copyright (c) 2026 Javis · MIT | `zai`, `zaiteam`, `minimax`, `volcengine`, `alibaba/cli`, `thirdparty`, `exchangeRates.js`, `currency.js`, `subscriptionDisplay.js`, `tokenRatePresentation.js`, `limits/burnRate.js`, `exporter.js`, `src/agent/*`, `collectorLock.js`, `limits/core.js`, `usage.js` | `collector/providers/{zai,minimax,volcengine,alibaba,relay}.mjs`, `collector/{exchange-rates,subscriptions,burn-rate,exporter,collector-lock,fleet-merge}.mjs`, `bin/agent-lib.mjs` |
| [`junhoyeo/tokscale`](https://github.com/junhoyeo/tokscale) & [`Javis603/tokscale`](https://github.com/Javis603/tokscale) (`cd0294aa`) | Copyright (c) 2025 Junho Yeo · MIT | `opencode.rs`, `opencode_schema.rs`, `gemini.rs`, `qwen.rs`, `commandcode.rs`, `clients.rs`, `scanner.rs`, `pricing/mod.rs`, `pricing/lookup.rs`, `pricing/aliases.rs` | `collector/cli-log-parsers.mjs`, `collector/providers/local-cli-tools.mjs`, `collector/pricing.mjs` |

### External public data sources (Wave 2)

- **Exchange rates**: [`@fawazahmed0/currency-api`](https://github.com/fawazahmed0/exchange-api) (CC0-1.0), fetched only when live FX refresh is enabled (`?live=1`), with offline floor rates built in.
- **Model pricing catalogs**: [LiteLLM](https://github.com/BerriAI/litellm) (MIT), [OpenRouter `/api/v1/models`](https://openrouter.ai/api/v1/models), and [`models.dev`](https://github.com/anomalyco/models.dev) (MIT), with a verified offline baseline table always available.

## Quota collection choices

Orca's ability to surface both session readings and account queries inspired
the choice of methods. This implementation is original. No Orca code, assets
or dependencies are distributed, and no Orca license is required to use it.
