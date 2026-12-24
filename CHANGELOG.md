# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions 0.8.0 and later are published as
[GitHub releases](https://github.com/0xBigotry7/ai-usage-dashboard/releases);
the version links below resolve once their tags are pushed.

## [Unreleased]

### Added

**macOS app**

- A dashboard window with a sidebar: the overview, a page for every source,
  token usage, history, and the settings. The sidebar can be dragged wider, or
  down to a strip of icons, and a switch at its foot stops the collector and
  starts it again.
- A plan card draws every limit that can stop work as a ring. Limits on one
  allowance sit inside each other, longest window outermost (OpenCode Go:
  month, week, 5 hours); a second allowance in the same plan is a smaller dial
  (Antigravity: Gemini and Claude models). The headline is the longest window,
  so a nearly spent month is no longer hidden behind a fresh week. A card with
  more than one arrangement offers them as dots. The Fable weekly limit is a
  ring on the Claude card. Rings keep the source's color and turn red only at
  the alert threshold. The collector describes the rings once (`gauge` in the
  snapshot) for every surface to draw.
- Click a ring or a line to choose which limit the reset bar counts down. The
  bar moves on to the next limit every 5 seconds (3, 8, 15 or never in
  Settings), and holds still while the pointer is on it.
- Cards can be put in any order: hold one and drag it, or use the list under
  Settings › Appearance. The lines on a card move the same way, and the first
  one leads the dial.
- A panel that opens out of the notch. Collapsed, it shows one plan at a time
  beside the camera housing; resting the pointer there opens every plan's card
  in one row, over full-screen apps too. Screens with a notch and screens
  without have a setting each: always there, on hover, or off, which is the
  default. It makes way for Blurt while Blurt is listening, read from the
  system's audio state; no microphone access is asked for.
  `aiusage-dashboard://notch` opens it for a few seconds.
- Several accounts of one source share a stack of cards, one in front and the
  others' edges behind it, with a number on the source's mark.
- Passive, hybrid and active quota collection for Codex, Claude Code, Grok
  Build, Antigravity and Kimi Code. Existing settings keep their behavior.
- Eight languages: English, Simplified and Traditional Chinese, Japanese,
  Korean, Arabic (laid out right to left), Spanish and French. The app follows
  the system unless one is chosen under Appearance › Language, and the desktop
  widget follows the app. That covers the help and field names on the Sources
  page, which the collector supplies in English.
- The window is the system's glass, with a setting for how clear or frosted the
  cards are, and follows light and dark mode. Marks and rings use each source's
  own brand color.
- "Raise the card under the pointer" lifts a card where the pointer rests: off,
  light (the default), medium or strong. A brand's mark moves with it, after the
  brand's own motion. Both keep still when Reduce Motion is on.
- A daily look for a new release. The app can install one after checking its
  checksum, version and signature; a copy built on your own Mac only reminds.
- General ends in the version, the user guide and **Report a problem…**, which
  opens a GitHub issue with the versions and each source's state filled in.
  Nothing is sent until you submit it.
- An app icon in Finder, Stage Manager, Mission Control, Spotlight and
  notifications. They showed a blank placeholder before.
- A desktop widget in three sizes, with the readings of the sources you choose.
  It runs in the App Sandbox and reads only a short list from the collector.
- A Sources page that turns each source on or off and sets how it is read, its
  folders and its keys. The choices are kept in
  `~/.usage-hub/desktop-connections.json`, mode `0600`.
- Optional launchers for the Gemini and Muse apps.
- `USAGE_HUB_UPDATE_REPO=owner/name` at build time makes a fork's app follow
  the fork's releases.
- `--demo` shows the app on synthetic data, with flags for a page, a width, a
  language and an appearance. `scripts/capture-menu-bar-preview.mjs` draws the
  documentation's pictures from it.
- In debug builds, `--demo-script steps.json` plays a script against the demo
  window from inside the app: clicks, hovers, drags, scrolling and keys, on elements named as the
  accessibility tree names them, with `expect` steps to check what came of
  them. It writes pictures, the tree, and a record of what each step found, and
  needs no Accessibility permission, so every control the demo leaves enabled
  can be worked before a release. A press that would land on something else
  fails instead: on a disabled control, on one scrolled out of view, or outside
  the window.

**Collector and web dashboard**

- OpenCode Go, Grok Build and Antigravity as sources. Grok Build is the one
  card for the Grok subscription; its passive and hybrid methods read the Grok
  Bot app's weekly cache. `USAGE_HUB_ANTIGRAVITY_PLAN` names the Antigravity
  plan, which `agy usage` leaves out, and a passive Antigravity reading can
  come from an Orca usage file.
- A Meta Muse card kept by hand: `USAGE_HUB_MUSE_FILE` turns it on, and the
  form at `/muse` on the collector saves the figures.
- `/api/sources` and `/api/widget` on the collector, for the macOS app and its
  widget.
- Several accounts of one source on one Mac, each read through its own sign-in
  folder or key. Extra accounts stay on this Mac unless they are set to publish.
  See [configuration](docs/configuration.md#several-accounts-of-one-source).
- Pay-as-you-go sources (DeepSeek, OpenRouter) have a strip of their own in the
  web dashboard and the macOS app. Each shows the balance, what was spent over
  the last seven days, and roughly how many days are left at that pace. A top-up
  is not counted as spend, and no pace is shown until the readings span a full
  day.
- `USAGE_HUB_BRAND_NAME` and `USAGE_HUB_BRAND_MARK` give an installation its own
  name and mark in the macOS app.
- `collector/claude-statusline.mjs` ships with the collector and writes its
  snapshot to the path the collector is configured to read.
- Every change in a source's state is written to the collector log with the
  reason the source gave.

**AI Usage League**

- League profiles now include local comparisons, device report imports,
  geometric achievements, PNG previews and interactive UTC history. Public
  reasoning is separated from input and known local reasoning from output.
- Explore League on web and in the Mac window with UTC custom ranges, trends,
  local and opt-in public rankings, offline model comparisons, opt-in daily
  histories and private circles. Circle entries are never copied from existing
  standings.
- In the Mac app the League is turned on under Settings › General, in a group
  that says what it is and what it downloads.
- League seasons on web and Mac with separate local and community rank
  histories, geometric Top 1%, 5% and 10% badges, and PNG challenge cards
  linking to the installation guide.
- Daily public Tokscale snapshots after first view, with local estimates and PNG
  export. Community submission remains off by default. Mac users can share a
  confirmed community rank.
- AI Usage League adds native macOS reports and opt-in local token scans for
  Codex, Claude Code, Kimi Code and Antigravity CLI, multi-device file merging,
  published benchmark references, exportable cards and opt-in community
  standings with read-only comparisons, explicit submission and withdrawal.
- New share cards. Each level has its own aurora, drawn from your usage: one
  curtain of light per model, stronger with more tokens. Portrait, square and
  wide, in all eight languages, to copy, share or save. The Mac app opens the
  same card for the period you picked, and its levels now go up to Titan.
- The League view (Token usage, History, Leaderboards, Model trends, Models and
  Circles) speaks the app's eight languages, laid out right to left in Arabic.
  In the Mac app it follows the language chosen there, in a browser the
  browser's. The report page around it at `/league/`, with the scan, the cards
  and the Community tab, speaks the same eight languages, and a menu on either
  page changes the language and remembers the choice.

**Documentation**

- A README that opens with the macOS app, a guide to everything in it, and
  Chinese versions of both.

### Changed

- A League scan reads every account of a source on this machine, not only the
  first, and shows their sum. Totals grow for anyone with more than one
  account.
- The League opens with what it needs from you: until local logs have been
  read, Token usage and History offer the button that reads them, in place of a
  page of dashes, and the view fills in without leaving it.
- Sources that have a vendor CLI now ask that CLI for usage instead of handling
  its token, because the CLI owns and renews its own sign-in. Claude Code
  answers a `get_usage` control request when `USAGE_HUB_CLAUDE_BIN` is set, with
  no prompt and no model call; `USAGE_HUB_CLAUDE_OAUTH_USAGE=1` is the older
  route, which reads the stored token. Codex uses `codex app-server` when
  `USAGE_HUB_CODEX_BIN` is set (the stored sign-in remains the fallback), and
  Antigravity uses `agy usage`.
- `USAGE_HUB_CLAUDE_SIGNIN_DIR` points Claude usage at a sign-in folder of its
  own, apart from the default one that every Claude Code process shares.
- `public/brands/palette.json` uses each brand's published colors instead of
  tints worked out from them.
- `UsageMenuBarApp.swift` is split into a file per part of the app. See
  [architecture](docs/architecture.md#display-clients).
- `ai-usage-hub` serves the web dashboard itself, from files the build
  prepares, and no longer runs the hosted app's server on this computer. The
  npm package has no dependencies: `npx ai-usage-hub` installs one package
  instead of vinext and everything under it.
- Releases: a tag that does not match `package.json` or has no changelog
  section stops the release before anything is built. The GitHub release stays
  a draft until the npm package, tested as packed, is published, and the
  package carries a provenance statement. Actions are pinned by commit, and the
  release is built on a named macOS image.

### Fixed

- The overview's list of limits at the alert line gives each a line of its own
  and shortens a long account name in the middle, so its percentage stays in
  view. The tooltip has them all.
- A collector that cannot read its connection settings reads no source, yet the
  web dashboard and the macOS app went on saying that it was collecting. Both
  now show the reason, over the cards from before.
- `ai-usage-hub` stops with one line and exit status 1 when the dashboard port
  is taken, instead of showing its address and opening the browser on whatever
  program holds the port. It waits for its own collector before it shows the
  address, exits with a failure status when the collector stops by itself
  (Ctrl-C is still a clean exit), and keeps running when no browser can be
  opened.
- `ai-usage-hub` also stops with one line, before anything is started, when
  `PORT` is not a port from 1 to 65535, when `HOST` cannot be listened on, and
  when the built pages are missing, as in a source checkout that was never
  built. `/display/` now leads to `/display`, as it does on the hosted
  dashboard.
- `ai-usage-hub` uses a collector that is already running, such as the macOS
  app's, instead of giving up. Its own collector stops when the command is
  killed or its terminal is closed. The page is served on both loopback
  addresses, so a program that holds the port on the other one can no longer
  answer `http://localhost:3000`. `--no-open` leaves the browser alone, a
  `USAGE_HUB_PORT` that is not a port is one line, every line of the collector's
  output carries its `[collector]` tag, and a `HOST` other than this computer's
  gets a note that the page shows usage only as `localhost`. An unknown option
  is named without Node's advice, and `help` and `version` work as commands.
- `ai-usage-hub configure`: arrow keys and Ctrl-U now edit a hidden answer
  instead of being saved into the key, and answers pasted together reach their
  own questions. Without a terminal each answer is read as a line of input. The
  Kimi Code flow names the file it writes like the others. A GitHub user name
  and a credit limit are checked, a blank limit keeps the saved one and `none`
  removes it. A weekly capacity may be written `10,000,000`, `10_000_000` or
  `10M`, and no longer as `0x10` or `1e6`. An env file that is a link stays a
  link, one that cannot be written is reported in one line, and a mistake in
  the command exits with status 2.
- `ai-usage-hub menubar` unpacks the new app beside the installed one and
  swaps it in only when it is whole, so a failed upgrade no longer leaves no app
  at all. It opens a copy that is already in `/Applications` instead of adding
  a second one, reports a failure in one line, and no longer points at a menu
  bar icon that is off by default.
- The page `ai-usage-hub` serves carries a Content-Security-Policy: it may load
  its own files and reach the collector on this computer, and nothing else.
- Hosted dashboard setup: `npm run generate:cloud-secrets` no longer replaces
  working secrets unless `--force` is given, `npm run configure:cloud` takes
  the dashboard's own address and answers a bad address or a damaged secrets
  file in one line, and the D1 schema is applied with
  `wrangler d1 migrations apply`, which can be run again after an upgrade. See
  [configuration](docs/configuration.md#optional-cloudflare-deployment).
- The npm package and the macOS app carry `THIRD_PARTY_NOTICES.md`, and the app
  the licence too. The notices now cover the League's QR code library and
  reference data and the libraries inside the built web page.
- An app built by a fork's release workflow follows the fork's releases, not
  this project's. `npm pack` refuses a `prebuilt/menubar.zip` of another version
  than the package.
- Readings keep the time they were taken. A fallback or relayed reading no
  longer carries the time of the poll, so an old one is marked stale in the web
  dashboard, the macOS app and the widget. The cloud validator no longer
  replaces a missing time with "now" or a non-numeric percentage with zero.
- A source that is not ready is never counted or labelled as live, and a window
  past its reset is no longer shown as the current figure.
- The web dashboard re-evaluates ages and staleness on a clock, so a page that
  cannot reach the collector stops showing "Live". A failed history request no
  longer holds back fresh usage.
- `npm run local` serves the dashboard on port 3000 again, or on `PORT`. It had
  moved to 5173, where the collector refuses to answer the page. A port already
  in use is now an error. The development server no longer asks
  workers.cloudflare.com where this computer is, both services stop when either
  one ends, and closing the terminal stops them.
- Closing the lid no longer turns sources to **Unavailable**. Requests cut off
  by sleep aren't counted as failures, and a source whose request got no answer
  is asked again as soon as the Mac wakes instead of up to 30 minutes later. An
  HTTP 429 or 5xx from the vendor is still waited out in full, however often the
  Mac wakes. Claude's stored-token route sends its request again after a wake,
  instead of holding on to the failure of one that sleep cut off for 15 minutes.
- Grok Build: a billing period with no usage yet is read as 0% used instead of
  an error.
- An Antigravity source that is on but has no `agy` executable says it is not
  configured, instead of showing an internal error.
- macOS: the app supervises its bundled collector. Unexpected exits restart with
  bounded back-off, a healthy collector already on port 4317 is never
  duplicated, and a collector whose app was killed stops instead of being
  adopted by the next launch.
- macOS: starting the collector no longer freezes the app while it looks for
  Node.js. The search runs in the background and gives up on any one candidate,
  the login shell included, after 10 seconds.
- macOS: right after launch the panel reads "Collector is starting…" and asks
  every second until the first round is in, instead of showing a connection
  error.
- macOS: the menu bar item on a MacBook with a notch shows just the plan with
  the least left. macOS hides an item that doesn't fit rather than shortening
  it, so the full row never showed there.
- macOS: a minimized or closed window can always be found again. The app shows
  its Dock icon while the window exists, and whenever the menu bar item is off.
- macOS: dates follow the language chosen in the app, and the Mac's own format
  when it speaks that language. Quota alerts are not repeated on every poll, the
  refresh button asks the collector to collect, and connection settings that the
  collector accepts no longer block saving.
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
- Desktop widget: it keeps the last reading, marked as such, while the collector
  is away, and leaves pay-as-you-go balances out instead of drawing them as a
  percentage.
- Missing numbers stay missing. A Codex answer without a credit balance or a
  percentage showed 0, a Codex log without a last-turn count dropped the
  session's first reading, and the hosted dashboard turned a token estimate
  without its figures into "0%".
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
- The local web page works when `PORT` moves it off 3000, and shows its first
  readings within seconds of a cold start instead of up to a minute later.
- `/display` shows the limits closest to running out when a source has more than
  three, not the first three it lists.
- In a narrow window the web dashboard's buttons move under the title instead of
  running off the right edge, and none of them turns into an empty box on a
  phone.
- AI Usage League: one Codex turn logged without its output count no longer
  fails the whole scan, and Kimi Code logs are read from `KIMI_CODE_HOME` when
  that is set. In the web dashboard the League switch sits inside the Manage
  panel. On Mac the arrow beside **Season history** can be seen in light mode.
- The hosted dashboard takes up to 32 sources per upload instead of 16, and an
  entry it refuses no longer takes the place of a good one.
- Estimated balances keep their "≈" on `/display` and in the copied summary,
  which marks estimated resets too. After the browser drops a wake lock, one
  click turns it on again.
- `ai-usage-hub menubar` says that the prebuilt app needs Apple silicon instead
  of installing one that can't start on an Intel Mac.
- The Claude executable must be an absolute path, and cloud push credentials are
  kept paired by source.
- macOS: Codex and Claude Code installed with npm can be run by the app. The
  collector is started with the folder of its Node.js on `PATH`, which an app
  opened from the Finder does not have.
- macOS: a plan shows one figure everywhere. The header of its page, the menu
  bar item and its tooltip now lead with the same limit as the card and the
  sidebar, instead of the weekly one; OpenCode Go with 18% of its month left
  read "99% left" there. The menu bar icons follow the order of the cards, leave
  out a source that is a ring on another card, and number the accounts of one
  source.
- macOS: a pay-as-you-go source says "7-day spend" only when its readings span
  the week; before that it says what was spent since which day, and an amount
  under a cent is "<$0.01", not "$0".
- macOS: Token usage has a "Recorded this week" tile that takes each source's
  subscription cycle or, where its logs know none, its last 7 days, and says
  which; Claude Code was listed there as having no records. A source that
  reports no cached figure shows one "Input" figure instead of "Cached input
  0", and the table's headings no longer break inside words in a narrow
  window: it slides sideways.
- macOS: in Arabic the row of cards fades out softly at its edge instead of
  drawing a dark band over the last card, and numbers and dates use the same
  digits as the wording. In every language numbers follow the language chosen in
  the app, as dates do.
- macOS: limit names on a source's page ("Weekly", "Gemini models · Weekly",
  "3-day"), the League's tiers and "Top 5%", and the collector's notes are
  translated: rejected keys, expired sign-ins, network errors, and the "Stale
  data · retrying" line, which is put together from translated parts.
- macOS: in a narrow window a plan's page puts its limits above the rest
  instead of squeezing both into columns, a reset line breaks before the time
  left and not inside it, the 24 hours / 7 days / 30 days chooser keeps each
  label on one line, a chart labels only as many dates as it has room for, and
  a Sources line drops "updated …" whole instead of cutting it short.
- macOS: a source with no limit, such as an API billed by use, no longer gets
  an empty trend chart on its page and in History.
- macOS: "Open Dashboard" in the menu bar panel opens the app's own window
  instead of a web address that only an npm install serves; a "Web dashboard"
  link appears beside it while that address answers. A card in the notch panel
  opens that source's page. Beside the notch an out-of-date reading is dimmed,
  and the open panel says when the collector is not answering or has stalled.
- macOS: Card order in Appearance has one line for each source; a source's
  accounts are one stack of cards and move together, as they do everywhere else.
- macOS: small red and orange text (a limit at the alert line, a pace warning,
  a source that needs attention) is darker by day and lighter at night, so it
  can be read on the window's greys; version numbers and small captions are no
  longer drawn in the faintest grey.
- macOS updates: a new version found before a relaunch is still offered after
  it, and the page no longer says "up to date" without knowing the latest
  release. Installing by itself waits until no window of the app is open,
  checks that the app's folder can be written before it downloads, and does
  not download a version again every hour after it failed. Remind me asks for
  permission to notify when it first has something to say.
- macOS: a collector that hangs is killed and replaced, at quit too, instead of
  holding the port against its own replacement. When Node.js is missing, the
  collector stops, or another program has port 4317, the window says so in your
  language and names the log only where there is one. A collector that answers
  with an error, such as settings it cannot read, is no longer called
  disconnected: its message is shown.
- macOS: Sources says when the collector in use is not the app's own: one of
  another version, left running by `npx ai-usage-hub` or `npm run collector`,
  is named with both versions.
- OpenRouter: a key without a spending limit, which is what OpenRouter issues by
  default, says what it spent this month instead of promising a figure that was
  shown nowhere.
- One source that is slow to answer no longer holds back the others. A round is
  shown after three seconds at the latest, and a late source is shown when it
  answers. Before, a vendor that timed out kept a newly started collector empty
  for up to a minute and made **Refresh** wait as long.
- Cloud sync no longer delays local readings: the upload and the read-back run
  beside the round. A failure is logged once instead of every cycle, is retried
  less and less often until **Refresh** is pressed, and is reported in the
  snapshot (`collector.cloud`).
- A vendor's tool that does not answer in time is ended for good, together with
  anything it started. A tool behind a wrapper script, or one that ignored the
  request to stop, was left running after every attempt, and an `agy` that
  ignored it stopped every source from being read again until a restart.
- When its port is taken, the collector no longer advises moving to another
  port, where neither the web dashboard nor the macOS app would look. It also
  refuses to start when another program holds the port on every address:
  macOS allowed that, and the collector then received that program's local
  traffic.
- The collector stops within two seconds of being asked. A client that stalled
  in the middle of a request kept it alive without limit, beside the collector
  started to replace it.
- A mistake in `~/.usage-hub/desktop-connections.json` no longer goes unseen.
  An unknown `mode` or `method` turns off that one source, whose card says
  what to correct; before, a wrong `method` stopped every source and a wrong
  `mode` was read as automatic, so a source meant to be off was still read.
  When the whole file cannot be read, the snapshot and `/healthz` say so
  (`collector.state` is `error`, with a message) instead of "online" or
  "starting".
- Codex says why its stored sign-in cannot be used. A machine where Codex was
  never signed in, and one signed in with an API key, were both told that the
  sign-in had expired; an expired one had a second wording.
- An answer that is not the usage document (an empty object, an error sent with
  HTTP 200) is an error on the card. It was shown as a live source with nothing
  to report, for Kimi Code, DeepSeek, OpenRouter, OpenAI API, GitHub Copilot,
  OpenCode Go and Codex.
- DeepSeek: an account whose money is in the USD balance showed "¥0". The
  balance with money in it is shown, and the note gives the amount of any
  other balance that holds money.
- Grok Build signed out says so and asks for `grok login`. It was reported as a
  connection error and the tool was started again and again.
- Antigravity asks for a sign-in only when `agy` does. A certificate fault
  ("signed by unknown authority") was also called "sign-in required", and a
  sign-in prompt that came without an error code was not.
- Claude's stored-token route asks again after a failed request on the usual
  schedule. One dropped request silenced it for 15 minutes, through Refresh
  and a wake; only a rate limit (HTTP 429) waits that long now. A page or an
  empty body in place of the usage is called an unexpected answer, not a
  network error.
- `USAGE_HUB_DISABLE_PROVIDERS=claude` turns off the Fable reading too. It
  still started Claude Code and showed a Fable card on its own.
- Antigravity with the Hybrid method and an Orca file keeps one set of limits.
  The two readings named the same limits differently, so rows came and went
  and their history was split in two.
- A Claude account whose plan has no separate Fable limit no longer gets a
  "Needs setup" Fable card that nothing could clear.
- Token totals from local logs:
  - one damaged log line with an impossible count (50 trillion tokens in one
    answer) is skipped and the total marked approximate; it was shown as the
    day's total and made the League read fail;
  - a line over 4 MB marks a total approximate, and a League scan partial, only
    when it may have carried usage; a pasted image or a tool's output no
    longer does;
  - archiving a Codex thread no longer lowers "today" and the weekly total on
    the dashboard, which now reads `archived_sessions` as the League does;
  - an answer that a resumed Claude Code session repeats stays with the session
    that logged it first, so the League's saved history no longer counts it
    under both;
  - when the Codex logs name no current subscription cycle, the 7-day sum is
    reported as `rolling_7d` ("Past 7 days") and no longer as the subscription
    cycle;
  - the conversion of a weekly percentage to tokens
    (`USAGE_HUB_*_WEEKLY_TOKEN_CAPACITY`) is also made for Codex and Kimi
    Code readings taken with the Passive or Hybrid method.
- The web dashboard writes its figures and dates in English whatever the browser
  language, keeping the reader's 12- or 24-hour clock, and money always shows
  its cents: `$1.52` no longer reads `$1.5` on plan cards, on `/display` and in
  the copied summary. `npm test` passes under any system language.
- Hosted dashboard: an open page reads the week of history once and then only
  what is new, every five minutes, where it re-read all of it every minute and
  used up the D1 free plan's daily reads in about two hours. A push is stored in
  one database round trip, and an older or replayed push no longer overwrites a
  newer reading.
- Hosted dashboard: a source nobody has pushed for seven days leaves the page.
  The sign-in says when no view code is set, when the address is plain http, or
  when the server cannot be reached, where it said "Incorrect view code" for all
  of them. A database that cannot answer is reported as that.
- Hosted dashboard: Antigravity keeps its two pools of limits on a Mac that
  reads the hosted copy, and credentials, paths, addresses and host names are
  taken out of the free text a collector uploads.
- Web dashboard: usage cards no longer wait for the history request, and every
  request has a time limit, so a refresh that never answers no longer freezes
  the page. A failed load says which of five things went wrong and what to do;
  an answer of the wrong shape shows that message, or drops the one bad card,
  where it replaced the page with a framework error.
- Web dashboard: the status line counts sources that are low on quota beside
  those that are stale or unavailable, and its dot is amber or red when
  something is wrong. The loading state names no source, and the page no longer
  jumps when the first reading arrives. An empty collector says "No sources
  connected".
- Web dashboard: the token tiles name the sources they count, and list a source
  that counts over another period with that period, where they said it had no
  data. A "today" count from an earlier day is left out. A limit with a count
  reads "630 of 1,000 used".
- Web dashboard: the copied summary reports the limit closest to running out
  beside the weekly one, and a prepaid source by its balance.
- `/display`: at 480×320 every tile keeps its full name, its state and a reset
  countdown for each limit, and a low-quota or unavailable state no longer
  covers the name. The view scales up on larger screens, stacks on a portrait
  one and keeps its buttons down to 320 px wide. Page turning can be paused,
  holds while a page is chosen and stops under reduced motion; page dots are 24
  px targets. Tiles say LAST KNOWN when the collector is gone and UNAVAILABLE in
  red, and an empty or all-hidden display says so.
- Web dashboard: keyboard shortcuts can be switched off under Manage, and no
  longer fire on a held key or with Shift. Small grey text is larger and meets
  4.5:1 contrast, and panels, meters, logos and selected states stay visible in
  forced-colours mode.
- Hosted dashboard: the page speaks for itself where it used the local wording
  ("Last upload", "Dashboard not reachable", "the collector's device only"),
  offers Sign out under Manage, and no longer offers the League, which needs the
  collector on the same computer. The sign-in panel fits a 480×320 screen.
- Web dashboard: Share and Copy work inside the embedded League, which shows a
  plain message when the collector is not running. Manage says that opening the
  League starts a daily download from tokscale.ai, and switching the League off
  asks the collector to stop it.
- Web dashboard: the refresh countdown reaches zero when the page reads again,
  also after a manual refresh, and the page looks again every 10 seconds while
  the collector does not answer, where it could wait a minute. Refresh keeps the
  keyboard focus, one refresh runs at a time, `/display` shows that it is
  refreshing, and Retry says "Retrying…". A signed-out hosted page asks nothing
  until the view code is entered, and its shortcuts wait as well.
- Web dashboard: the bars on a card are the past 24 hours, one per hour, with a
  gap where nothing was read; a manual entry has none. A limit whose reset has
  passed reads "Reset passed" instead of "Stale · just now", and its old figure
  no longer warns; a limit with nothing left is "used up", not "low quota". A
  sliver shows as "<1%" or ">99%", an overdrawn balance as "-$3.20", a round
  countdown as "in 1h". A source that only counts tokens shows the count on its
  card. The status line names the source and limit of the next reset, says how
  old the snapshot is once two reads have been missed, and counts hidden
  sources. An outage is explained once, not in two panels.
- Web dashboard: token details give a model's share to one decimal, say
  "1 session" and "1 request", and no longer print internal field names. In a
  narrow card the line beside a total goes below it whole instead of breaking
  in the middle of a phrase.
- Web dashboard: Escape closes Manage and returns to its button, shortcuts work
  again after ticking a checkbox there, and settings changed in one tab reach
  the others. The skip link lands on the content, a source's name is read once,
  and the page says so when JavaScript is off. An address with no page gets a
  page in the dashboard's look with the way back. The picture used in link
  previews is 1200×630 and a sixth of its size.
- `/display`: the tab is titled "Display". Keep awake is remembered on this
  device and comes back after the screen was locked; where a browser cannot
  keep the screen awake or go full screen, the button says so or is left out.
  A prepaid source leads with its balance, a manual entry is marked MANUAL, a
  source that only counts tokens shows the count, and the clock turns on the
  minute.
- Hosted dashboard: several accounts of one source stay together, in the local
  page's order. An overdrawn balance is no longer shown as 0. The sign-in takes
  only the page's own small JSON request. Pictures and scripts carry the same
  security headers as pages, and `/_vinext/image` no longer answers 500. The
  schema file can be applied again to a database that already has the tables.
- AI Usage League: joining a private circle by invitation works on the reference
  service. It used to answer "Expired or full" and leave a member nobody could
  use.
- AI Usage League service: Open League keeps answering past 5,000 scores (it
  shows the top 5,000 and your own row), a model or tool total needs three
  contributors in a circle and five on Open League, names may be written in any
  script (Thai, Hindi, accents typed apart, `·` and apostrophes), a repeated
  create or join with the same key succeeds, one member keeps up to 120 periods
  on a board, and the rate limit counts an IPv6 /64 network. Operators: deploy
  the Worker together with this release.
- AI Usage League: on a circle or Open League board your own row shows its real
  place and share, and the other members are ranked with your score counted. It
  used to read "≈undefined".
- AI Usage League circles: a failed request says what happened in your language
  (no connection, service down, nickname taken, invitation used up) and one
  message replaces the last; a board that cannot be read offers **Try again**,
  and **Forget local key** only when the service no longer knows the key; the
  key is saved before it is sent, so a lost answer loses neither a new circle
  nor a membership; a key that Open League does not know as a member is no
  longer shown as one; invitation days and uses are checked on the page; and a
  period that moves with the date says that its board starts empty every UTC
  day.
- AI Usage League, Models: every benchmark result names its model (GPQA diamond,
  FrontierMath, SimpleQA Verified and SWE-Bench verified showed nameless cards)
  and can be found by name or model key; scores are rounded to four decimals and
  context sizes read "1.05M" everywhere.
- AI Usage League, Leaderboards: public standings that finish downloading appear
  without closing and reopening the view. While they download the page says so
  instead of "No verified snapshot", it says when downloads are paused, and a
  day or month without a board yet offers **Refresh public standings**.
- AI Usage League, public boards: a live page or profile that arrives in an
  unexpected shape no longer blanks the view or prints "NaN" and "[object
  Object]", and a page with no accounts says so. An opened profile requests its
  GitHub portrait only after **Load GitHub avatars**, as the list does.
- AI Usage League, local scan: more published model names keep their name
  instead of falling under **Other / unrecognized** (`gpt-5.4-mini`,
  `gpt-5.1-codex-max`, `gpt-4o`, `o3`, `o4-mini`, `claude-3-7-sonnet`,
  `gemini-2.5-flash-lite`, `gemini-3-pro-preview`, `kimi-k3.2-flash`), without
  counting saved history twice; and a source with several accounts is read in
  full, not only its default account. Operators: a circle score with the model
  breakdown needs the Worker of this release.
- AI Usage League, reading local logs: a source that cannot be read no longer
  costs the others their result, and the message names it and the cause
  (switched off, another read running, damaged saved history, collector not
  answering). **This year**, **All time** and older ranges say from which day
  the logs were read and how to read the rest, and the League view says so when
  only the sample is loaded.
- AI Usage League, Community: **Withdraw** is offered whenever this browser
  holds a credential for the server, also with **Join the community ranking**
  off, and the note says that earlier entries exist. The value line names the
  models that have no list price, and the League button reports a collector that
  is not answering instead of opening a broken frame.
- AI Usage League view: translations no longer say "this Mac" where the page
  also runs in a browser on Linux; the headings "Open League / humans", "Models
  / models.dev", "Local / Reconciliation" and "Circles / Read only" are
  translated, and Open League has one name in each language; the month calendar shows whole, evenly sized day tiles; Arabic
  labels are no longer set in a monospaced face; and a long dialog title keeps
  the close button beside it.
- AI Usage League, Day Breakdown: a tool lists each model once with the number
  of sessions, instead of one identical line per session.
- AI Usage League view, keyboard and screen readers: the focus stays on the
  control just used when the page redraws (period, tab, sort, pager), moves to
  **Back** on a profile and returns to the row it was opened from; every select
  has a name, dialogs are named by their title, table headers are marked as
  such and a loading profile is announced.
- AI Usage League: the guide, the Community tab and an empty Circles tab now say
  that each way of opening the League (`127.0.0.1`, `localhost`, another
  browser, the Mac app sidebar, the Mac app’s Cards & settings) is a separate
  client with its own credential and circle keys; the Community tab names the
  client it is open in, and the guide says what to do if you have used several.
- The collector says in one sentence why it cannot start: a `USAGE_HUB_PORT`
  that is no port, a port reserved for the system, a `USAGE_HUB_HOST` that is
  not this computer's. These were Node stack traces. It prints the address it
  really listens on, asks no vendor anything before it listens, and writes a
  line to the log when it stops, with the reason.
- The collector's API answers `HEAD` like `GET` without a body, and a known
  address asked with the wrong method answers 405 with `Allow` instead of 404.
  The codes `not_found` and `muse_not_configured` replace two sentences in the
  `error` field.
- A history database or private env file that stays unreadable is reported in
  the log once, not every minute; a poll interval below the minimum is
  mentioned when it is raised; a Muse entry that could not be saved leaves its
  reason in the log.
- Before the first turn of the day, "Tokens recorded today" says 0 and each
  card keeps its Today row. It said "Not available", as for a source whose logs
  cannot be read, and the row was gone until something was used.
- A token capacity set with `configure capacity`, or changed in
  `~/.usage-hub/env`, shows on the next round or **Refresh**, not up to five
  minutes later.
- A Claude Code project folder that is a link to a folder kept elsewhere is
  counted. It was passed over without a word, and the totals were short by it.
- The collector gives back the memory of an AI Usage League scan ten minutes
  after the last one. It kept every record it had read until it was stopped.
- `/api/history` takes `since`, as the hosted dashboard's does: the open web
  page now fetches the week once and then only what is new, a few kilobytes in
  place of megabytes.
- The history database is written to only when a reading changed, and a round
  is stored in one step. With 16 cards the collector wrote about 600 MB a day
  to keep 1 MB of history; it now writes a fiftieth of that. A database that
  another program holds for a moment is waited for instead of losing the
  reading.
- A vendor that answers HTTP 429 is no longer asked again three seconds later.
- `USAGE_HUB_GROK_BIN`, `USAGE_HUB_AGY_BIN` or `USAGE_HUB_CLAUDE_BIN` pointing at
  nothing that can be run says so on the card, as a setting to correct. It was
  shown as `spawn … ENOENT` and retried like an outage. A Claude Code that exits
  before it answers passes on what it said, such as the option an older version
  does not know.
- A 403 from a proxy or a firewall is shown as "Access blocked (HTTP 403)" and
  tried again, instead of telling you that your key or sign-in was refused.
- `KIMI_CODE_BASE_URL` may be the API's address, its `/coding` or `/coding/v1`
  part, or the usage endpoint itself. One with a query, or without `https://`,
  is named on the card instead of being asked at a mangled address or shown as
  "Invalid URL".
- `USAGE_HUB_PROVIDERS` and `USAGE_HUB_DISABLE_PROVIDERS`: a name that is no
  source's is reported in the log with the valid ones, which the configuration
  guide now lists, and `;` or a space separates as well as a comma. A list that
  names `claude` keeps the Fable ring on the Claude card.
- An OpenRouter key without a spending limit no longer reports a monthly reset,
  which the web dashboard showed as the next reset to wait for.
- Smaller corrections to what sources say: Copilot's "Credits by model" says how
  many models it leaves out; "1 model request" for OpenAI; the Antigravity note
  about untouched limits only when there is one; the OpenCode Go card names a
  command that works without a source checkout; a wrongly typed list in a Kimi
  or OpenAI answer is "an unexpected answer", not a JavaScript error; a line of
  `agy usage` that cannot be read, a token capacity that is not a number, and
  a prepaid balance each leave a correct line in the log.
- The Claude status-line helper leaves an empty line and one sentence when its
  input is not what Claude Code sends, instead of a stack trace after every
  reply.
- The Muse form keeps what was typed when an entry is refused, says which field
  to correct, and offers only dates it accepts. It follows a light system
  appearance, its buttons no longer break over two lines on a phone, and
  figures such as `0x10` or `1e9` are refused instead of read as numbers.

- **League, smaller things.** The monthly reference on the report page is now
  Jellyfish's AI Engineering Trends, December 2026 edition (median developer
  61M tokens a week in November 2026), compared with the month's weekly
  average; the Q1 2026 figures it replaces were about five times lower. A circle
  board below its minimum counts scores instead of members and says whether
  yours has arrived. Removing a member revokes the open invitation. Counts take
  the singular ("1 member", "1 day"), relative times and "and 3 more" follow
  each language, and errors in Circles are no longer shown in the colour of
  success. A view left open over midnight UTC moves on to the new day, Groups
  no longer changes the board chosen for the other lists, and a period chosen
  inside a profile keeps the list behind it. Sources in the credits are links,
  avatars that GitHub does not deliver say so, and a long device name no longer
  pushes the table off a phone. On the report page, browser Back returns from
  the League view, deleting one tool's saved history keeps the other tools, the
  imported files and the fee, the fee takes cents, an import too large to count
  is refused whole, the review dialogs have Cancel, and "Too many requests" is
  told apart from an unreachable server. Scans asked for at the same moment
  wait their turn instead of failing, a linked Kimi sessions folder marks the
  report partial, and text from public profiles can no longer reverse its
  reading order. Device exports and card files have dated, uniform names.
  A language chosen in the League view changes the report page at once, and
  the other way round. Short figures on the report page round as they do in
  the League view (8.25M, where it said 8.24M). In Arabic the weekday column
  of the year calendar shows whole names and the phone pager stays on one
  line. The collector answers `HEAD` for the League's files and `405` with
  `Allow` for a wrong method.
  The League service names what is wrong with a request, sends `Retry-After`
  with 429, refuses nicknames made of invisible letters, and expires old
  standings on a database without circle tables. Operators: apply
  `league/circles.sql` again (one new index) and deploy the Worker.
- macOS, wording and numbers: money keeps its cents (`$8.40`) and token counts
  are written one way, as on the web dashboard; one source or session is no
  longer "1 sources" or "1 sessions"; a reset is written the same way on every
  line of a page; a card says "left" throughout; the pace line reads "at this
  rate, N% used by the reset" and is left out for a limit not yet used or
  already used up; the alert setting says it counts what is used.
- macOS, languages: Arabic keeps a percent sign on the right side of its number
  inside a sentence; French sets its no-break space before `:`, `;`, `?`, `!`
  and `%` everywhere; Korean no longer shows the "은(는)" placeholder; Chinese
  writes "Token" one way; Japanese, Korean and Traditional Chinese each use one
  term where they used two; the pace line says "used" in every language; the
  demo's own words and the League's **Save PNG…** are translated.
- macOS, alerts and status: a quota alert is sent once per cycle even when the
  reading hovers at the threshold or the source reports the reset a few seconds
  differently; a notification opens the dashboard, and the update reminder
  opens **Settings › General**; "Local collector disconnected" goes as soon as
  the collector answers again; only the collector's own status turns the
  header orange; a failed history read is tried again at the next reading and
  is not shown as a fault while collecting is stopped; the menu bar item's
  tooltip leaves out sources without a limit; **Launch at login** shows when
  macOS still wants its approval.
- macOS, layout: in Arabic the header's buttons keep clear of the window's
  close, minimize and zoom buttons; the icon strip's edge no longer runs
  through the zoom button; a card that fits at the end of the row is not
  dimmed; a history chart's legend names only the lines it draws; the
  Pay-as-you-go page is aligned like the others; an extra account's mark moves
  as its source's does; the ring around an account number is no longer
  see-through in exported pictures; the card order list can be worked with
  VoiceOver (**Move up**, **Move down**).
- macOS, updates: release notes are shown as plain text without the release's
  own pull request; a version about to install itself is not announced as one
  to install by hand; a failed install keeps saying so until that version is
  installed; a download the server refuses is reported as such; the new copy
  is fully in place before the old one is moved away; requests carry no
  cookies; a copy run from source calls itself a development build and offers
  no update. The problem report writes an extra account as its number, not the
  key you gave it.
- macOS, start-up and links: without Node.js the login shell is asked again
  every ten minutes, not every minute; `aiusage-dashboard://settings` opens
  **Settings › Other places** while the widget's readings are off, and
  `aiusage-dashboard://notch` opens the dashboard when the notch panel is off;
  `--demo-page` with an unknown name ends with a message instead of drawing
  the overview.
- macOS, what the collector says: its notes and errors with a value in them
  ("Claude usage endpoint answered HTTP 503.", "Codex sign-in expired 3 hours
  ago…", "Credits by model: …") and the name of the way a card was read are
  translated in all eight languages, as the fixed ones were. A token total
  marked "≈" says why under it, on a source's page and on Token usage. A
  collector set to a slower round (`USAGE_HUB_POLL_INTERVAL_MS`) is called
  stalled only after three of its own rounds, not after five minutes. The
  League's industry reference is Jellyfish's November 2026 median of 61M tokens
  a week, compared with the month's weekly average, as on the report page.

### Security

- A web page open on the same computer could overwrite the manual Muse entry:
  a request whose address began with `//` and the page's own host name passed
  for the form's own page. Such addresses are no longer read as naming another
  server, `/api/sources` refuses a request the browser marks as coming from
  another site or another local port even without an `Origin` header, and JSON
  answers carry `nosniff`.
- When `USAGE_HUB_CLOUD_URL` changes while the collector runs, the viewer
  session of the old dashboard is no longer sent to the new address, and the
  old dashboard's cards no longer stand in for it during an outage.
- A malformed request could end the collector, and any web page open on the same
  computer could send one. It is now answered with an error.
- Asking a vendor's command line for its version no longer hands it the
  collector's environment, with every other provider's keys in it.
- Local paths and email addresses are taken out of error messages before a
  snapshot is pushed to a hosted dashboard.
- Vulnerable web and build dependencies are upgraded or overridden, and CI has
  an audit gate for high and critical advisories. See
  [dependency security](docs/dependency-security.md).
- With `USAGE_HUB_HOST` set to a network address, the collector answered any
  computer that sent `127.0.0.1` as its Host header: usage, local paths, and the
  Muse form. It now answers this computer only, and says so when it starts.
- A damaged Codex `auth.json` could put a few characters of the file, taken
  from around the fault, on the card, in the log and in cloud sync. The card now
  says that the file is damaged and nothing else.
- Cloud sync also removes a key or token that a vendor's tool quoted in its
  error (`sk-…`, `ghp_…`, `github_pat_…`, `Bearer …`, a JWT) from every text
  before it is sent.
- The undocumented `CODEX_USAGE_URL` is gone. It sent the Codex sign-in token
  to whatever address the environment named, plain HTTP included.

## [0.10.2] - 2026-08-04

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

[Unreleased]: https://github.com/0xBigotry7/ai-usage-dashboard/compare/v0.10.2...HEAD
[0.10.2]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.2
[0.10.1]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.1
[0.10.0]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.0
[0.9.1]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.9.1
[0.9.0]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.9.0
[0.8.3]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.3
[0.8.2]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.2
[0.8.1]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.1
[0.8.0]: https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.8.0
