# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions 0.8.0 and later are published as
[GitHub releases](https://github.com/0xBigotry7/ai-usage-dashboard/releases);
the version links below resolve once their tags are pushed.

## [Unreleased]

### Added

- League profiles now include local comparisons, device report imports, geometric achievements, PNG previews and interactive UTC history. Public reasoning is separated from input and known local reasoning from output.
- Explore League on web and in the Mac window with UTC custom ranges, trends, local and opt-in public rankings, offline model comparisons, opt-in daily histories and private circles. Circle entries are never copied from existing standings.
- League seasons on web and Mac with separate local and community rank histories, geometric Top 1%, 5% and 10% badges, and PNG challenge cards linking to the installation guide.
- Daily public Tokscale snapshots after first view, with local estimates and PNG export. Community submission remains off by default. Mac users can share a confirmed community rank.
- AI Usage League adds native macOS reports and opt-in local token scans for Codex, Claude Code, Kimi Code and Antigravity CLI, multi-device file merging, published benchmark references, exportable cards and opt-in community standings with read-only comparisons, explicit submission and withdrawal.
- Several accounts of one source on one Mac, each read through its own sign-in
  folder or key. They share a stack of cards, one in front and the others'
  edges behind it, and a number on the source's mark tells them apart. Extra
  accounts stay on this Mac unless they are set to publish. See
  [configuration](docs/configuration.md#several-accounts-of-one-source).
- macOS: the app looks for a new release once a day and says so under
  General. It can install one after checking its checksum, version and
  signature. A copy built on your own Mac only ever reminds you.
- macOS: the notch panel has a setting for screens with a notch and one for
  screens without: always there, on hover, or off. A setting made before
  carries over, and a screen without a notch then shows the panel on hover.
- macOS: the sidebar can be dragged wider, or down to a strip of icons, and
  starts out wide enough for every name.
- macOS: the desktop widget speaks the language chosen in the app, right to
  left in Arabic. It used to be in English only.
- macOS: a switch at the foot of the sidebar stops the collector and starts
  it again.
- macOS: General ends in the version, the user guide and **Report a
  problem…**, which opens a GitHub issue with the versions and each source's
  state filled in. Nothing is sent until you submit it.
- macOS Sources now supports passive, hybrid and active quota collection for Codex, Claude Code, Grok Build, Antigravity and Kimi Code. Existing settings keep their previous behavior.

- macOS: cards can be put in any order. Hold a card and drag it; the
  others slide aside to make room, and the order is kept. The same order
  can be set from the list under Settings › Cards. The lines on a card
  move the same way, and since their order decides the dial, moving a line
  also moves its ring.
- macOS: click a ring or a line to choose which limit the reset bar under
  the dial counts down. The bar moves on to the next limit every 5 seconds
  (3, 8, 15 or never in Settings), and holds still while the pointer is on
  it.
- macOS: “Raise the card under the pointer” lifts a card where the pointer
  rests: off, light (the default), medium, or strong, which also lights the
  plate where the pointer is and catches the nearest edge.
- macOS: a brand’s mark moves while the pointer rests on its card, after
  the brand’s own motion: Claude’s loader, the Codex spin, OpenCode drawing
  its mark, the Cursor cube’s tumble on the Grok Build card, Antigravity’s
  breathing. DeepSeek’s whale swims. Every mark stays still when Reduce
  motion is on.
- macOS: the app speaks English, Simplified and Traditional Chinese,
  Japanese, Korean, Arabic (laid out right to left), Spanish and French. It
  follows the system language unless one is chosen under Settings ›
  Appearance › Language, and switches without a relaunch. Notes the
  collector sends are shown as sent.
- macOS: the settings are grouped into Appearance, Cards, Notch panel,
  Alerts, Other places and Sources. A wide window lists the groups down
  the side; a narrow one, and the menu bar popover, show them as tabs.
- macOS: the dashboard window is the system’s glass and follows light and
  dark mode. By day the open notch panel keeps only a notch-high strip
  black and lays the cards on glass below it.

- macOS: a plan card draws every limit that can stop work as a ring. Limits
  on one allowance sit inside each other, longest window outermost (OpenCode
  Go: month, week, 5 hours); a second allowance in the same plan is a smaller
  dial (Antigravity: Gemini and Claude models). The headline is the longest
  window, so a nearly spent month is no longer hidden behind a fresh week.
  A card that has more than one arrangement offers them as dots, and the
  choice is kept per source. The Fable weekly limit is a ring on the Claude
  card instead of a card of its own. Rings keep the source’s colour and turn
  red only at the “Alert at” threshold. The collector describes the rings
  once (`gauge` in the snapshot) for every surface to draw.
- macOS: “Card size” draws the plan cards large, medium or small, in the
  dashboard and in the notch panel alike.
- macOS: the cards are plates of glass, and “Opacity” in the dashboard sets
  how clear or frosted they are. Marks and rings use each source’s own brand
  colour on dark backgrounds (Claude `#D97757`, Kimi `#1783FF`, DeepSeek
  `#4D6BFE`, Antigravity and Gemini `#3186FF`, Codex `#7095FE` from the
  middle of its app icon’s blue, Grok white)
  in place of the lightened tints `palette.json` carried.
- macOS: a panel that opens out of the notch. Collapsed, it shows one plan
  at a time beside the camera housing, changing every 7 seconds; resting
  the pointer there opens every plan’s card in one row, over full-screen
  apps too. More cards than fit slide sideways instead of wrapping. It
  leaves the notch itself to Blurt while Blurt runs, and stays out of the
  way while Blurt’s own island is in use. It is off until “Notch panel” is
  turned on in the dashboard; `aiusage-dashboard://notch` opens it for a few
  seconds.
- `USAGE_HUB_BRAND_NAME` and `USAGE_HUB_BRAND_MARK` give an installation its
  own name and mark in the macOS app.
- Native macOS six-card overview with no main scrolling list, per-card quota,
  reset and freshness information, and on-demand token/window details.
- Single-row original-color menu-bar icons with percentages, plus paging for
  more than six configured providers in the overview.
- Isolated `--demo` mode, reproducible synthetic native screenshot, bilingual
  documentation, and presentation regression checks. No private collectors,
  remote-host configuration, or credentials are included.
- `collector/claude-statusline.mjs` ships with the collector and writes its
  snapshot to the same path the collector is configured to read.
- Pay-as-you-go sources (DeepSeek, OpenRouter) leave the plan cards for a
  strip of their own in the web dashboard and the macOS panel, and are no
  longer drawn in the menu bar's icon row. Each shows the remaining balance,
  what was spent over the last seven days, and roughly how many days are left
  at that pace. The collector works the spend out from the balance readings
  it keeps in local history: a top-up is not counted as spend, and no pace is
  shown until the readings span a full day.

### Changed

- macOS: the cards in the window stay in one row that slides sideways, as in
  the notch panel, and come to rest on a whole card. They used to wrap onto a
  second row.

### Fixed

- macOS: dates follow the language chosen in the app, and the Mac's own format
  when it speaks that language.
- macOS: right to left, rings start at the top and the dial under the pointer is
  the one that answers. Arrows point the way they lead.
- macOS: a reset known only by its day holds until that day is over, on the
  cards as in the collector. Limits turn red at your alert threshold on a plan's
  page too.
- macOS: moving a line on a card no longer forgets the place of a limit that is
  missing from the current reading, and switching the history range quickly no
  longer shows the range before.
- macOS: cards read their resets to VoiceOver and offer their arrangements as
  actions. The notch panel keeps still when Reduce Motion is on.
- The desktop widget keeps the last reading, marked as such, while the collector
  is away.
- The hosted dashboard no longer turns a token estimate without its figures into
  "0%", takes up to 32 sources per upload instead of 16, and an entry it refuses
  no longer takes the place of a good one.
- `/display` shows the limits closest to running out when a source has more than
  three, not the first three it lists.
- The local web page shows its first readings within seconds of a cold start
  instead of up to a minute later.
- Estimated balances keep their "≈" on `/display` and in the copied summary,
  which marks estimated resets too. After the browser drops a wake lock, one
  click turns it on again.
- Missing numbers stay missing. A Codex answer without a credit balance or a
  percentage showed 0, and a Codex log without a last-turn count dropped the
  session's first reading.
- OpenRouter: a key limit that never resets is measured against everything the
  key has spent, not against this month.
- Signing out of a source sticks. A timeout right after it no longer brings the
  previous account's reading back.
- Turning Claude Code off, or reading it passively, stops the Fable query too.
- Several accounts of one source no longer push each other's session logs out of
  the cache, which made every cycle read them all again.
- A cloud snapshot whose body stalls is given up after 15 seconds instead of
  holding up every later refresh.
- `configure` and the cloud scripts keep the comments and other lines of
  `~/.usage-hub/env`, write it atomically, and honour `USAGE_HUB_ENV_FILE`.
  `KIMI_CODE_HOME` and `USAGE_HUB_DB` can be set in that file, and a path there
  may start with `~/`.
- The local web page works when `PORT` moves it off 3000.
- The desktop widget leaves pay-as-you-go balances out instead of drawing them
  as a percentage.
- `ai-usage-hub menubar` says that the prebuilt app needs Apple silicon instead
  of installing one that can't start on an Intel Mac.
- macOS: starting the collector no longer freezes the app while it looks for
  Node.js. The search runs in the background and gives up on any one
  candidate, the login shell included, after 10 seconds.
- An Antigravity source that is on but has no `agy` executable now says it is
  not configured, instead of showing an internal error.

- macOS: the app has an icon. Finder, Stage Manager, Mission Control,
  Spotlight and notifications showed a blank placeholder, because only the
  Dock was given the mark, and only while the app ran.

- macOS: a card can be picked up anywhere on it, and as often as you like.
  Before, the second long press after a drag did nothing, and the lines on
  a card swallowed the press. Lines in the settings list follow the pointer
  from the start of the drag.
- macOS: reordering cards while a source is switched off no longer sends
  that source to the end; it comes back where it was.
- macOS: the menu bar item on a MacBook with a notch shows just the plan
  with the least left. macOS hides an item that doesn’t fit rather than
  shortening it, so the full row never showed there. A position saved by
  an earlier build that put the item under the notch is moved once.
- macOS: right after launch the panel reads “Collector is starting…” and
  asks every second until the first round is in, instead of showing a
  connection error and then nothing for up to a minute.

- Require an absolute path for the Claude executable. Keep cloud push
  credentials paired by source, mark undated uploads and expired Muse widget
  readings stale, and advance the web dashboard's next reset as time passes.

- Upgrade vulnerable web/build dependencies: Next.js 16.4.6, aligned React/RSC
  19.3.1, vinext 1.4.6, and patched transitive tooling. Update the existing
  sharp override and constrain Satori's fflate dependency to the compatible
  0.7.5 security patch. Add a high/critical audit gate to CI. No collector,
  provider credentials, private deployment, or installed app changes are part
  of this dependency update.

- The macOS menu bar app now supervises its bundled collector. Unexpected
  child exits restart with bounded backoff, loopback health checks recover a
  missing listener, and a healthy external collector on port 4317 is never
  duplicated. App shutdown cancels pending restarts.

- Readings keep the time they were taken. A Claude status-line snapshot used
  as a fallback no longer carries the time of the poll, so an old reading is
  marked stale in the web dashboard, the menu bar app and the widget instead
  of appearing current. The cloud validator no longer replaces a missing time
  with "now" or a non-numeric percentage with zero.
- A source that is not ready is never counted or labelled as live, and a
  window past its reset is no longer shown as the current figure.
- The web dashboard re-evaluates ages and staleness on a clock, so a page
  that cannot reach the collector stops showing "Live". A failed history
  request no longer holds back fresh usage.
- Cursor desktop sign-ins that are encrypted at rest are reported as
  unreadable rather than as signed out. No attempt is made to decrypt them.
- macOS: the panel opens in one window instead of two, connection settings
  that the collector accepts no longer block saving, quota alerts are not
  repeated on every poll, the refresh button asks the collector to collect,
  and a collector whose app was killed stops instead of being adopted by the
  next launch.

- Grok Build: a billing period with no usage yet is read as 0% used. The CLI
  omits a zero percentage, which made the card report an error from each
  reset until first use.
- macOS: the dashboard window can always be found again. The app is a
  background app with no Dock icon, and with the menu bar item off (the
  default) a minimized or closed window had no way back. It now shows its
  Dock icon while the window exists, and whenever the menu bar item is off;
  clicking it reopens the window.

- Resolve the advisories that made the dependency audit gate fail on every
  pull request: cross-spawn (critical), ws through the Cloudflare tooling
  (high), semver, terser and minimatch. Only `package-lock.json` changed; see
  `docs/dependency-security.md`.

### Changed

- macOS: the notch panel steps aside as soon as Blurt is listening, read
  from the system’s audio state for Blurt’s process. No microphone access
  is asked for.
- `public/brands/palette.json` uses each brand’s published colours for
  both entries instead of a lighter and a darker tint worked out from them.
- macOS: `UsageMenuBarApp.swift` is split up. The notch panel, card
  reordering and the settings page’s building blocks each have a file of
  their own (`NotchPanel.swift`, `CardReorder.swift`, `SettingsPage.swift`).
  Nothing in behaviour changes with the move.

- Sources that have a vendor CLI now ask that CLI for usage instead of
  handling its token, because the CLI owns and renews its own sign-in. Claude
  Code answers a `get_usage` control request when `USAGE_HUB_CLAUDE_BIN` is
  set, with no prompt and no model call. Codex uses `codex app-server` when
  `USAGE_HUB_CODEX_BIN` is set (the stored sign-in remains the fallback), and
  Antigravity uses `agy usage` in place of driving the terminal interface.
- `USAGE_HUB_CLAUDE_SIGNIN_DIR` points Claude usage at a sign-in folder of its
  own, apart from the default one that every Claude Code process shares.
- Removed: renewing the Claude sign-in by sending a model request. Claude Code
  now fetches usage itself, so nothing needs renewing from outside.
- The Grok card is named Grok Build and is the only card for the Grok
  subscription. The Cursor and Grok Bot readers are removed: Cursor encrypts
  the sign-in they depended on.
- Every change in a source's state is written to the collector log with the
  reason the source gave.

### Security

- A malformed request could end the collector, and any web page open on the same
  computer could send one. It is now answered with an error.
- Asking a vendor's command line for its version no longer hands it the
  collector's environment, with every other provider's keys in it.
- Local paths and email addresses are taken out of error messages before a
  snapshot is pushed to a hosted dashboard.

## [0.10.2] - 2026-08-04

### Added

- `npx ai-usage-hub configure <provider>` — the interactive key/capacity
  setup now ships inside the CLI, so npx installs can configure Kimi, the
  documented API adapters, and quota capacities without cloning the
  repository. Secrets are still entered without echo and stored in
  `~/.usage-hub/env` with mode `0600`, now written atomically.

### Changed

- An expired Codex login is reported precisely ("Codex login expired NN
  hours ago — run any codex command on this machine to re-login") instead
  of a generic authentication error. Automatic token refresh is deliberately
  not implemented: Codex refresh tokens are single-use, so a second
  refresher would invalidate the CLI's own login; the reasoning is
  documented in the security notes.

### Added

- `ai-usage-hub configure <provider>` CLI subcommand (`kimi`, `openai-api`,
  `openrouter`, `deepseek`, `github-copilot`, and `capacity`), so npx users
  can save optional provider credentials without cloning the repository.
  The `npm run configure:*` scripts now share the same packaged flows
  (`bin/configure-lib.mjs`): non-echoing secret prompts, `~/.usage-hub/env`
  with mode `0600`, atomic writes.

### Changed

- An expired Codex login now shows precisely how long ago the stored access
  token expired ("Codex login expired 26 hours ago — run any codex command on
  this machine to re-login") by decoding the JWT `exp` claim locally, and the
  collector skips the doomed usage request. Auto-refresh stays deliberately
  unimplemented: Codex refresh tokens are single-use (rotating), so a second
  refresher outside the CLI could invalidate the CLI's session; see
  docs/security.md.

## [0.10.1] - 2026-08-04

### Changed

- The npm package is published as `ai-usage-hub` (the unscoped
  `ai-usage-dashboard` name is taken on the registry); the CLI command is
  `npx ai-usage-hub`.
- The dashboard shell shrank to a 149-line composition: the topbar, overview
  strip, provider grid, access gate, and connection/footer sections are now
  focused memoized components, with shared derived state and keyboard
  shortcuts extracted into dedicated hooks and the copy-summary builder into
  a pure module. Every frontend file is under 200 lines.

## [0.10.0] - 2026-08-04

### Added

- The project is now installable from npm: `npx ai-usage-dashboard` starts
  the local collector plus the prebuilt web dashboard and opens the browser;
  `ai-usage-dashboard collector` runs the collector alone, and
  `ai-usage-dashboard menubar` (macOS) installs the bundled prebuilt menu
  bar app into `~/Applications` and launches it. The tarball ships `bin/`,
  `collector/`, the prebuilt `dist/` web output, and `prebuilt/menubar.zip`
  (macOS arm64; other platforms use the web dashboard). The release
  workflow publishes to npm when an `NPM_TOKEN` secret is configured and
  skips with a notice otherwise.

### Changed

- `vinext` moved from devDependencies to dependencies (it serves the
  prebuilt `dist/` at runtime); `next`, `react`, `react-dom`, and
  `drizzle-orm` moved to devDependencies — they are bundled into `dist/`
  at build time and are not needed at runtime.

## [0.9.1] - 2026-08-03

### Added

- The macOS menu bar app now discovers Node.js from Homebrew, nvm, mise,
  asdf, or the login shell PATH (override with `USAGE_HUB_NODE`), verifies
  the 22.13 floor, shows an actionable menu bar warning when no usable
  runtime is found, and logs its collector to
  `~/Library/Logs/AIUsageDashboard/collector.log` instead of discarding
  output.
- An SVG favicon.

### Changed

- Session-log scanners keep a per-file cache: unchanged files are never
  re-opened, making warm scans ~13x faster with zero file reads on a
  typical refresh; entries leaving the seven-day window are evicted.
- README restructured product-first: a concise pitch, quickstart, and menu
  bar install up top, all concepts and deployment detail in a second part.
  The zh-CN mirror matches.

### Fixed

- Log lines longer than 4 MB are skipped while streaming instead of being
  buffered whole, so a corrupted no-newline session file can no longer
  balloon collector memory; skipped lines mark the estimate as approximate.

## [0.9.0] - 2026-08-03

### Added

- Claude Code provider adapter: observed input/output tokens for today and the
  rolling seven days from local session logs (`~/.claude/projects`), with
  request-level deduplication, subagent (sidechain) inclusion, per-model
  totals, and an mtime pre-filter that keeps multi-gigabyte log trees fast.
  Only numeric usage fields are read — never message content or credentials.
- Community scaffolding: issue forms (bug, provider-endpoint break, adapter
  proposal), a pull-request checklist, a code of conduct, Dependabot updates,
  and a tag-triggered release workflow that builds, checks, and attaches the
  packaged macOS menu bar app with its SHA-256 checksum.

### Changed

- The dashboard, collector, configuration scripts, and macOS menu bar now
  speak English by default; date and number formatting follows the viewer's
  locale instead of a hardcoded one.
- History API responses over 48 hours are downsampled into hourly buckets so
  weekly windows chart their full range instead of truncating at ~2 days.
- CI now runs a Node 22/24 matrix, executes the collector tests on macOS, and
  no longer installs an unused Python toolchain.

### Fixed

- A malformed `USAGE_HUB_POLL_INTERVAL_MS` no longer collapses the collector
  into a 1 ms refresh loop.
- The OpenAI usage adapter follows pagination, so seven-day totals no longer
  silently drop a day.
- A corrupted history database no longer crash-loops the collector; history
  degrades to a no-op store while live quota collection continues.
- Kimi millisecond rate-limit windows are no longer misread as seconds, and
  unknown units skip the window instead of failing the provider.
- Forced refreshes are no longer dropped when a periodic refresh is already
  in flight.
- The dashboard no longer re-renders every second, aborts superseded usage
  polls, re-acquires the screen wake lock after the system releases it, and
  returns Cmd/Ctrl+R to the browser.
- Providers with a missing key now report "needs configuration" instead of an
  authentication error.

## [0.8.3] - 2026-07-30

### Fixed

- Manual refresh can make one immediate recovery attempt after an
  authentication or missing-configuration result, then remains under the
  normal five-minute cooldown. Ready data and transient-error backoff cannot be
  bypassed by repeatedly refreshing.
- History timestamp coverage no longer depends on the calendar date when the
  tests run.

## [0.8.2] - 2026-07-30

### Changed

- Provider APIs are polled at most once every five minutes while the menu bar
  and browser continue reading the local cache every 60 seconds.
- Transient failures receive one short retry followed by a 2 / 5 / 10 /
  30-minute backoff. Authentication failures are still shown immediately.

### Fixed

- A single timeout, connection reset, or HTTP 429 no longer clears a provider
  card. The first two failed cycles retain the last successful quota and token
  snapshot with its original timestamp; the third failed cycle shows the error.
- Low-level DNS, connection, and timeout codes are preserved in safe collector
  error messages instead of being reduced to `fetch failed`.
- Cached last-good values keep their original observation time in local
  history, preventing stale values from being recorded as fresh samples.

## [0.8.1] - 2026-07-26

### Added

- Codex session logs now expose separate local-day and subscription-cycle
  records with input, output, cached-input, reasoning-output, session, and
  per-model breakdowns.
- The dashboard presents three non-additive Token layers: today recorded,
  subscription-cycle recorded, and calibrated quota conversion.
- The macOS popover shows today's observed total and its input/output
  composition before the model breakdown.

### Changed

- Observed Codex usage is preferred over a quota-capacity conversion in the
  dashboard and macOS companion. The collector remains the canonical source of
  the preferred method.
- OpenAI Organization Usage retains input and output totals for each model and
  labels its range as account-level rolling seven-day usage.
- The hosted snapshot allowlist preserves token period, scope, and optional
  component fields without inventing zero-valued breakdowns for older clients.

### Fixed

- Forked or resumed Codex rollouts that replay ancestor counters with rewritten
  timestamps no longer multiply the parent's usage. The final replay state is
  retained as a zero-contribution delta baseline so gaps before the first novel
  child observation are not lost.
- Sibling rollouts sharing a missing ancestor deduplicate their exact common
  prefix, and incomplete ancestry is marked as an estimate.
- Cached input and reasoning output are emitted only when they satisfy their
  input/output subset invariants; neither is added to the total again.
- Reporting windows now exclude token events after the requested cutoff.

## [0.8.0] - 2026-07-26

### Added

- Native macOS menu bar companion: three-provider summary in the status item,
  complete quota-window popover, explicit stale (`旧`) and error (`异常`)
  states, pace projections when a real window duration and reset time exist,
  and opt-in, cycle-deduplicated 70% / 80% / 90% quota alerts.
- Packaged menu bar builds include and start the loopback collector, while
  `USAGE_HUB_DASHBOARD_URL` can set the Dashboard button's destination at
  build time.
- `configure:capacity` safely writes a local Codex or Kimi token calibration
  without requiring users to edit the credentials file by hand.
- Session-log token estimates now report deduplicated `totalTokens` with the
  cached-input-read portion broken out as `cachedInputTokens`.
- The collector validates the request `Host` header and only serves loopback
  hosts (`127.0.0.1`, `localhost`, `[::1]`).
- The hosted history API response includes a `truncated` boolean, set when the
  10,000-row response limit cuts off older points in the requested range.
- Collector tuning variables `USAGE_HUB_HOST`, `USAGE_HUB_PORT`,
  `USAGE_HUB_POLL_INTERVAL_MS`, `USAGE_HUB_DB`, and `USAGE_HUB_ENV_FILE`.

### Changed

- `USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY` and
  `USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY` no longer have a default. Without a
  user-calibrated value, no quota-converted token estimate is produced and only
  the quota percentage is shown. The capacity is a user calibration value, not
  an official provider limit.
- Session-log estimates align the counting window with the subscription quota
  cycle embedded in log events (`rate_limits.secondary`), falling back to the
  past seven days when no window is found.
- The cross-provider Token headline selects one preferred method per provider,
  includes quota conversion only when a capacity was explicitly calibrated,
  lets an explicit subscription-wide calibration take precedence over
  machine-local logs, and marks inferred or mixed-scope totals as estimates.
- The collector starts its loopback listener before slow provider refreshes,
  and the packaged menu app retries briefly during cold start.
- Both the hosted ingest route and the local history store retain only the
  most recent 31 days of samples; older rows are pruned automatically.
- The collector version string is read from `package.json` instead of a
  hardcoded constant.

### Fixed

- Resumed or forked Codex sessions no longer double-count tokens inherited
  from the parent session's cumulative counter; lost events between samples no
  longer undercount because counter deltas are preferred over per-turn usage.
- Repeated cumulative `token_count` events with an unchanged counter no longer
  count the same turn twice, and an expired quota window can no longer pin the
  session-log estimate to the previous subscription cycle.
- OpenAI Organization Usage no longer double-counts audio tokens:
  `input_tokens` already includes the audio/image subsets, so only input and
  output tokens are summed.
- An adapter that throws unexpectedly no longer takes down the whole
  collection cycle; it is reported as an error provider while the other
  adapters continue.
- The GitHub Copilot adapter's `X-GitHub-Api-Version` header is corrected to
  `2022-11-28`; the previous value was not a valid GitHub API version.
- The hosted ingest route clamps self-reported future timestamps to the
  receipt time, so a pusher with a skewed clock cannot write history rows
  dated in the future.

[Unreleased]: https://github.com/0xBigotry7/ai-usage-dashboard/compare/v0.8.3...HEAD
[0.10.2]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.2
[0.10.1]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.1
[0.10.0]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.0
[0.9.1]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.9.1
[0.9.0]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.9.0
[0.8.3]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.3
[0.8.2]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.2
[0.8.1]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.1
[0.8.0]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.0
