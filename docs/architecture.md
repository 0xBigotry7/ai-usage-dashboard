# Architecture

BurnRings separates collection, normalization, storage, and display.
The collector reads a provider's credentials where they are kept and sends them
to that provider alone. No other part of BurnRings receives them.

```mermaid
flowchart LR
  A["Provider adapter"] --> B["Normalized provider object"]
  C["Local session-log estimator"] --> B
  B --> D["Loopback collector"]
  D --> E["SQLite history"]
  D --> F["Local dashboard"]
  D --> K["/display always-on view"]
  D --> J["macOS app: window, menu bar, notch"]
  D --> W["macOS desktop widget"]
  D -. "sanitized HTTPS push" .-> G["Cloudflare Worker + D1"]
  H["Private or third-party collector"] -. "same normalized schema" .-> G
  G --> I["Authenticated hosted dashboard"]
```

## Components

### Provider adapters

`collector/providers/index.mjs` is the local registry. Each adapter:

1. asks the vendor's own command-line tool, calls an API with a key the user
   gave, or reads data already on this machine;
2. fetches quota data;
3. normalizes windows, reset times, balance, and status;
4. attaches zero or more independent token estimates.

The registry holds Codex, Claude Code (plus its Fable limit), Grok Build,
Antigravity, Kimi Code, OpenCode Go, GitHub Copilot AI Credits, OpenAI
Organization Usage, OpenRouter, DeepSeek balance, and a hand-kept Meta Muse
snapshot. Z.AI, MiniMax, Volcengine, Alibaba and Relay have their own setup
flows. OpenCode, Gemini CLI, Qwen Code, Command Code and MiniMax Code can also report local
tokens without a subscription reading. The [provider guide](provider-development.md)
lists the contracts for a new source.

Each adapter runs on its own clock in `collector/provider-refresh.mjs`: at most
one request every five minutes, one quick retry after a transient failure (not
after an HTTP 429, which asks for fewer requests), then a back-off that grows
from 2 to 30 minutes. Through the first two failed
rounds the last good reading stays up, keeps its original time, and says that
it is retrying; the third replaces it with the error. One source failing or
backing off never delays another. A failure without an answer is not waited out
once the computer has joined another network: a Mac started before its Wi-Fi
asks again in the next round.

Sleep is not an outage. A Mac with its lid closed wakes for a few seconds every
so often, long enough to send a request and too short to hear back.
`collector/sleep-watch.mjs` notices a sleep by a timer that fires far too late.
A request that gets no answer during one, or in the first minute after it,
isn't counted: the last reading stays up with its original time. Each wake is
followed by three rounds, one after another, which skip the back-off such a
request left and leave sources that aren't due alone. A 429 or a 5xx is the
vendor asking for a wait whenever it comes: it is counted, and its back-off
runs on through any number of wakes. A key turned down in that first minute is
asked about again before the card says so. The macOS app reads the collector
every few seconds meanwhile.

On macOS, `collector/collection-method.mjs` sits in front of that clock. It
applies the method picked for a source (default, passive, hybrid or active) and
decides whether a local reading is good enough or the account is asked. See
[Choose a quota method](../apps/macos-menu-bar/README.md#choose-a-quota-method).

### Accounts and cards

A source's id is its card's id. An extra account of the same source gets
`<source>--<key>` and a refresh clock of its own (`collector/accounts.mjs`).
Splitting a source into this Mac and a remote snapshot gives `--local` and
`--remote` (`collector/account-cards.mjs`). Accounts are never inferred from a
login, an email address, or a plan name.

`collector/gauge.mjs` then describes the rings of each plan once, so that no
client has to work them out. A ring is a limit that can stop work on its own.
Limits on the same allowance share a pool; a second allowance inside the plan
is a second pool. A limit that is read separately, such as Claude's Fable, joins
its plan's card and its own source is marked `mergedInto`.

### Permissions and data flow

`NetworkConsent.swift` writes the effective Mac mode and vendor permission to a
separate file before reflecting the change in settings. A Mac on which no mode
was ever chosen starts in Local + Live Feeds (`PrivacyNetworkMode.startAutomatically`),
unless that file holds a restriction marked `chosen`.
With no preference, online modes allow queries and Local Only blocks them.
`discovery.mjs` fills in the programs and the key that were found in the
vendors' usual places, for the server's own rounds only and not while queries
are blocked. The headless agent does not use it. The default
quota path checks fresh local readings first. `cli-process.mjs` coordinates
in-flight reads per physical profile, shares identical invocations and hands
off the profile after the child process exits. `network-policy.mjs`
rechecks the file at dispatch and the server watches it to cancel background
work. An invalid managed policy is offline. See [configuration](configuration.md)
for standalone CLI behavior. A desktop collector and a headless agent cannot
own the same data directory at the same time.

`tool-updates.mjs` works out how a command line was installed, looks up the
newest version offered there and gives the command that installs it. An
installation it does not recognize, and a preview version, get no answer. The
result travels with `/api/sources` and never with a card, so it stays out of
history, exports and uploads. `SourcesModel` keeps it for the cards.

`collector/league/pricing-core.mjs` is shared by Node, BurnBoard and the Atlas
WebView. The badges of the Mac app need its prices in Swift, so
`LeaguePage.swift` has a copy, and `tests/month-value.test.mjs` compares the two.
A new price also needs a decision about the name of its model, see
[Adding model names](cloud-sync.md#adding-model-names).
The payback calculation reads current local calendar month logs and matches
priced usage with the corresponding configured fees. The quota period, a rolling
seven-day total and the local calendar month are separate measures.

### Local collector

`collector/server.mjs`:

- binds to `127.0.0.1:4317` by default and rejects requests whose `Host` header is
  not loopback (`127.0.0.1`, `localhost`, or `[::1]`);
- refreshes adapters concurrently;
- serves the routes below;
- stores normalized history in `~/.usage-hub/usage.db`, compacting samples older
  than 31 days and preserving reset and currency boundaries. Bounded retention
  is optional. A local observation timestamp marks eligible primary samples.
  Pre-upgrade and remote readings keep their history without being shared.
- adds cloud and headless device cards only to the local usage, refresh and
  widget responses. These projections never enter spend, export or history.
- optionally pushes a sanitized snapshot to an HTTPS endpoint;
- optionally merges additional sanitized providers from the hosted dashboard;
- exits when the macOS app that started it is gone, so that a later launch
  never adopts stale code.

| Route | For | Returns |
| --- | --- | --- |
| `GET /api/usage` | every client | the latest snapshot of all sources, with the computer's name. The name is removed before a snapshot is synced |
| `GET /api/history` | charts | percentage history, seven days unless `hours` says otherwise, and only what is newer than `since` when that is given. The hosted route of the same name defaults to 24 hours, and marks an answer it had to cut short with `truncated` |
| `POST /api/refresh` | every client | a snapshot after a manual refresh, within each source's own limits |
| `GET /api/widget` | the desktop widget | a short list, without the accounts hidden there: each plan's name, tier, colour, limits with the percentage left and the reset, and the age of the reading; pay-as-you-go balances; the language to use; and, after a start, that the first readings are still coming in |
| `GET /api/resets` | Mac reset calendar | confirmed early recoveries and refills for the last 30 days, computed locally on demand; any request from a web page is refused. Returns 503 if history is unavailable |
| `GET /api/sources` | the macOS app | how each source is set up. It names local paths, so any request from a web page is refused |
| `GET` and `POST /api/claude-line` | the macOS app | says how [Keep it current](configuration.md#claude-keep-current) stands for each Claude card and turns it on or off for one. With `byItself`, it adds the line only where nobody has to be asked. Any request from a web page is refused, and a `POST` without the [key](security.md#network-boundaries) too |
| `GET` and `POST /muse` | the user | a small form for the hand-kept Muse snapshot |
| `GET /league/…` | BurnBoard | its web page, scripts and the offline model catalog |
| `POST /league/preview` | BurnBoard | Local-only display rows from the last finished read matching the selected tools, current log roots and history range, with a per-source fallback |
| `POST /league/scan/<source>` | BurnBoard | token totals from that source's local logs. `X-League-History: all` reads further back than this month and the last; `X-League-Retain: local` keeps daily counters in `~/.usage-hub/league-history/`, and `erase` deletes them |
| `POST /league/tokscale/<status\|on\|off\|refresh>` | BurnBoard | the downloaded public standings, and the switch that pauses the download |
| `POST /league/tokscale/<world-on\|world-off\|me>` | BurnBoard | the same answer, after adding or removing Viberank and clawdboard for the [Global board](league.md#global-board), or marking the user's own public handle |
| `POST /league/page/…`, `/league/profile/<name>`, `/league/avatar/<id>` | BurnBoard | one page of public standings, a public profile, and a picture, fetched from Tokscale and GitHub while downloads are on |
| `GET /healthz` | the macOS app and `burnrings` | version, the computer's name and the time of the last snapshot |

Every `POST /league/…` request is refused unless it comes from this computer,
names the collector's own address as its `Origin`, and carries
`X-League-Local: scan`. A web page elsewhere can do none of that, with one
exception: the dashboard's own page may ask for `tokscale/off`, so that switching
BurnBoard off there also stops its downloads.

No route changes how a source is connected. Some change what the collector
keeps: the Muse form saves a reading, `/api/subscriptions` what plans cost,
BurnBoard's switches turn the public downloads on or off and keep the handle
marked as the user's own, and a scan can keep or erase its daily counters.
`/api/claude-line` changes Claude Code's settings, and the
[sync routes](cloud-sync.md#local-collector-loopback-api-apicloud-sync) the
sign-in, the sync settings and the account. A change through
`/api/subscriptions`, `/api/claude-line` or the sync routes needs the
[key](security.md#network-boundaries), the others need none.

The macOS app writes `~/.usage-hub/desktop-connections.json` itself, and the
collector reads it at the start of every cycle. If that file is broken,
collection stops with an error rather than falling back to defaults that might
contact an account.

Providers read back from the cloud are tagged `remote_snapshot` and excluded
from the next outbound push, preventing loops.

The separately configured hosted dashboard reader scopes its in-memory
session, last successful cards and retry clock to the HTTPS origin, viewer
file path and its contents. It checks the file before each round and before
publishing a response. Changing the viewer or disabling cloud access discards
old state, including late replies. Local collection continues during the
network request. A failed read keeps the observation time on cached cards.

A transport failure, HTTP 408 or 5xx, or a plain 403 on a previously working
read waits 2, 4, then at most 5 minutes for the next eligible poll.
A wake can shorten a transport wait. A server challenge, rejected login or
cold 403 keeps the longer backoff of up to 30 minutes. Rate limits and explicit
`Retry-After` deadlines also apply to manual refreshes. Only a 401 can renew
a viewer session during a read. Provider sign-ins are independent.

On failure, the local `collector.cloud.read` object includes `kind`, consecutive
`failures` and `retryAt` (earliest scheduled retry). A successful read clears
those fields. Compare `okAt` with each card's `updatedAt` to distinguish a
connection problem from an upstream device that has stopped sampling.
These timings apply to hosted dashboard reads. Hourly Cloud Sync, uploads
and each provider's polling schedule have separate clocks.

### First round

The local collector can publish available cards after three seconds while
other reads finish. A loopback snapshot with `collector.initializing: true`
tells the Mac app and browser to keep those cards visible and check for
arrivals with a bounded series of GETs. These requests never start another
provider query. A missing flag keeps the behavior of older collectors.

During the first local Codex scan the primary account can show a quota event
from the last ten minutes. The scanner visits recently modified files first,
selects by event time, and still processes older files and fork parents.
This preview is added only to local display responses. The complete result
supplies history, token totals, exports and uploads.

### Token estimators

The normalized provider object can contain `tokenEstimates[]`.

`api_usage` contains exact model token counters returned by a documented
provider usage endpoint. It sets `estimated: false` and may attach a request
count.

`quota_percentage` multiplies the provider's weekly percentage by a configured
capacity. It can represent account-wide usage but relies on a calibration
assumption. There is no built-in capacity: the estimate is only produced when
the user sets `USAGE_HUB_*_WEEKLY_TOKEN_CAPACITY`, otherwise the quota
percentage is shown alone.

`session_logs` scans local Codex JSONL files for `token_count`, model metadata,
and rollout relationships. It emits a `today` record and a `weekly_cycle`
record, which aligns with the weekly quota cycle embedded in log events. When
the logs name no current cycle, the second record covers the trailing seven
days and is named `rolling_7d`.

The Codex reader keeps per-file parse results in memory and checkpoints
them locally between launches. The disk key covers the profile directory
and session name. File identity, size and nanosecond change times guard
unchanged hits. For append-only JSONL, the reader verifies samples of the
old prefix at the beginning, middle and end, then starts at the saved byte
offset with the previous model and fork state. This assumes normal Codex
append behavior. Sampling cannot detect every edit to the middle of a file
that also grew. An incomplete last line or a changed Zstandard stream
requires reparsing that file.

Reads stop at the size observed before scanning. A file that changed during
the read does not replace its checkpoint. The parser still recalculates time
windows, parent replay deductions and per-model totals across all records.
Bump the disk cache version when changing how a record is parsed.

`collector/log-cache.mjs` provides file metadata checks, prefix sampling,
shared in-flight reads and private atomic storage. The source owns its
serialization and validation rules. The local calendar month can also save
older Codex counts under a separate key space. Entries derived from these
reduced counts cannot seed the weekly quota reader. BurnBoard can read both
caches. Its wider window never expands either cache on disk. With daily
retention enabled it can keep older counts in a separate BurnBoard cache.

The collector runs the weekly scans of Claude Code, Codex, Kimi and
Antigravity logs in a second Node process (`collector/scan-child.mjs` starts
`collector/scan-worker.mjs`). One process serves the sources of one round,
returns the finished token estimates and exits, so the memory a scan used
goes back to the system. The next process resumes from the same disk cache.
A scan that dies or passes five minutes is answered with the last counts for
up to ten minutes, marked approximate. When no second process can start, the
logs are read inside the collector. So are the logs of a profile with more
than 128 MB of results that are in no disk cache, which every new process
would parse again: Claude Code logs written through Bedrock, Vertex or a
gateway, whose model names are not saved, or a cache folder that cannot be
used. The month view, BurnBoard and the other
CLI readers still read inside the collector.

The Mac and web clients send one random `X-League-Batch` per retained read
and the same `X-League-Sources` on its requests. The collector groups its own
scan results by batch, verifies the active roots and atomically replaces a
single display copy when all eligible sources have returned. The preview
can read this file without waiting on the scan queue. Client-supplied
reports, imports and unfinished scans never populate it. Per-tool coverage
warnings are independent of batch completion.

Kimi and Antigravity share per-file results across dashboard and report
reads. Each request filters time and deduplicates again. Antigravity stores
a separate UTC fingerprint so old daily checkpoints still merge after an
upgrade. A changed database or WAL invalidates the entry. For OpenCode,
Gemini CLI, Qwen Code, Command Code and Grok Build, the memory cache holds at most
4,096 files and 20,000 turns. A change reparses just that file.
During startup the display projects completed cards and a possible Codex
preview into local reads until the first publication. Polling that view
does not write samples, trigger uploads or start a second collection.

Claude Code's separate log estimator reads from `projects/` under its config
folder, into `today` and `rolling_7d` records: its logs carry no quota cycle,
so the second is always the trailing seven days.

Each rollout is a cumulative counter stream. Before delta accounting, a child
rollout's leading sequence of cumulative token vectors is matched against its
ancestor chain; a matching replay prefix is discarded. The first novel child
turn then uses its per-turn counter as the inherited baseline. This preserves
parallel-child work without counting a replayed parent history again.

The reported `totalTokens` equals `inputTokens + outputTokens` when the source
provides the component counters. `cachedInputTokens` is a subset of input and
`reasoningOutputTokens` is a subset of output, so neither is added again. The
collector does not inspect or export message bodies. This source covers this
machine only and can miss other devices, deleted logs, or unwritten events.

The provider view compares these methods without merging them. The
cross-provider overview has three independent layers: observed today, observed
in the current subscription cycle, and calibrated quota conversion. Overlapping
periods and scopes are never added together.

### Display clients

The responsive React dashboard is the full analysis client. Provider toggles,
warning thresholds, and copied summaries are browser-local preferences and do
not change collection. Built-in providers use local SVG artwork; custom
providers fall back to their normalized `shortName`.

`/display` is a separate React surface for 480×320 and 800×480 always-on
screens. It prioritizes quota windows, reset times, balances, available model
tokens, and freshness over dashboard controls. It shows three providers per
page below 680 pixels and four at larger widths, rotating pages every eight
seconds. Fullscreen and Screen Wake Lock are explicit user actions. The route
uses the same authenticated API and normalized data as the dashboard; it
introduces no additional collection or credential path.

The macOS app is a native client of the same API. It polls once per minute and
never queries a provider itself. It bundles the collector and keeps it running
(`CollectorSupervisor.swift`), or uses one that is already there. The window,
the menu bar popover and the notch panel draw the same cards from the same
snapshot, so a card looks and reads the same everywhere. When the
collector is stale or out of reach, the cards say so. Launch at login is registered with
macOS `SMAppService`.

The app is a Swift package with no dependencies outside the system frameworks,
in `apps/macos-menu-bar/Sources/UsageMenuBar`:

| Files | Hold |
| --- | --- |
| `UsageMenuBarApp.swift` | App delegate, data model, the panel and its pages, the status item |
| `CollectorSupervisor.swift` | Starting, checking and restarting the bundled collector |
| `GaugeModel.swift`, `GaugeViews.swift`, `GaugeInspection.swift` | The rings of a card: what to draw, drawing it, and hover inspection |
| `QuotaPace.swift`, `QuotaPaceText.swift` | Time markers on quota rings and even-pace comparisons |
| `LimitPace.swift` | Whether a limit is low, used up or runs out before its reset, and the words for it; also compiled into the widget |
| `WidgetFeed.swift` | What the widget makes of `/api/widget` at a given moment; compiled into the widget, tested here |
| `BrandAssets.swift` | The providers' marks and colours; also compiled into the widget |
| `CardRail.swift`, `CardReorder.swift`, `CardStack.swift` | The row of cards, dragging them, several accounts in one place |
| `NotchPanel.swift`, `NotchPlace.swift`, `AudioActivity.swift` | The notch panel, when it shows, and when it makes way |
| `WindowSidebar.swift`, `SidebarWidth.swift` | The window's sidebar |
| `UsageHistory.swift`, `UsageTimestamp.swift`, `TokenViews.swift`, `MenuPresentation.swift` | Trends, ISO timestamp validation, token totals, prepaid balances |
| `ResetCalendarPage.swift` and the other `Reset*.swift` | NextReset, local recovery matching, and the opt-in public reset feed |
| `SettingsPage.swift`, `SourcesPage.swift`, `AboutLine.swift` | Settings |
| `LeaguePage.swift` and the other `League*.swift` | [BurnBoard](league.md) |
| `DeviceMarks.swift` | Names and marks of synced computers, where each card shows, groups in the sidebar |
| `DesktopPreferences.swift`, `Accounts.swift` | The settings file shared with the collector; telling accounts apart |
| `Localization.swift`, `Translations.swift` | Languages; also compiled into the widget |
| `MarkMotion.swift`, `AppIcon.swift` | The moving marks and the app icon, drawn in code |
| `Updater.swift` | Checking for a release and installing it |
| `ToolUpdate.swift` | The mark for a newer version of a command line, and its command |
| `SignInNotices.swift` | The notification when a sign-in runs out |
| `DemoData.swift` | The synthetic data behind `--demo` |

`--demo` picks synthetic data before the collector supervisor exists. It can
save only its own window, so a picture for the documentation can't include a
live account or the desktop.

The desktop widget (`apps/macos-widget`) is a sandboxed WidgetKit extension
inside the app. It talks to the loopback API only, and its sandbox keeps the
app's settings, the credentials and the user's files out of its reach. Whatever
it needs to know, such as the language, comes with `/api/widget`.
`WidgetBoard.swift` draws the three sizes and `UsageWidget.swift` keeps the
timeline. The files it shares with the app are listed in
`scripts/widget-sources.mjs`, so both say the same about a limit. Its bundle has
its own copy of `public/brands`.

### Freshness and honest absence

A provider update older than the client freshness threshold is labeled stale;
its last data remains visible so an outage is not confused with zero usage.
The threshold is 10 minutes, and 45 for Claude. A reading keeps the time it was
taken, never the time it was last polled or relayed. The rule lives in three
places that must agree: the web app (`lib/provider-selectors.ts`), the macOS app
(`UsageMenuBarApp.swift`), and the widget feed
(`collector/desktop-preferences.mjs`).

The desktop widget is patient on top of that. WidgetKit lets it ask again after
15 to 60 minutes, so by the rule alone nearly every reading would look old
between two answers. One that was current when the collector gave it counts for
90 minutes there (`WidgetPool.patience`).

Until its reset a limit only runs down. An old reading at the alert line
therefore keeps its red number and its sign in the Mac app and the widget, with
its age beside them. One that was in order turns grey, since nobody knows
whether it still is, and one from before the reset says nothing about the limit
any more.

An old reading is a fault only where the collector asks. Claude Code is not
asked by default, and Kimi Code can't be once its short sign-in has run out.
Such a reading, and that of any source on **Passive**, is marked `passive`: it
says how old it is, without a warning colour, and doesn't count as needing
attention. A reading kept after a question that failed has no such mark.

Risk is derived from the highest available quota window, not only the weekly
window. If there are not enough real history points to draw a trend, the
dashboard says that history is still accumulating instead of fabricating a
line. Missing quota capacities and model-level data remain “not provided.”

A prepaid balance has no total and no reset, so it never gets a percentage or a
ring. The collector works out what was spent from the balances it kept: a drop
between two readings is spend, a rise is a top-up. Pace and days left are
projections, and wait until the readings span 24 hours.

### Reset-time inference

When a provider omits `resetsAt`, the dashboard may estimate the next reset only
after sanitized history shows an actual percentage drop for that exact window.
The midpoint between the last pre-reset and first post-reset samples becomes
the anchor. The UI advances by the provider-reported duration and labels the
result as estimated. Without an observed drop, the time remains unknown.

### Account resets and public forecasts

The calendar keeps three kinds of evidence separate.

1. **Account deadlines.** `collector/billing-cycle.mjs` accepts a start
   supplied for that exact meter. For Kimi and OpenCode Go, it can also
   infer a monthly start when local readings on both sides of a normal
   renewal are close enough and belong to the same account and meter. A
   long gap or an early deadline change leaves the duration uncertain.
   A fallback of 30 days is labeled approximate. For GitHub Copilot and
   OpenRouter, a reset at the start of the next UTC month allows the actual
   calendar length, including a leap February.
2. **Recoveries on this computer.** `collector/reset-events.mjs` reads the
   history for a connected account and checks that a later observation
   confirms the gain. A later deadline indicates an early reset. An
   unchanged deadline indicates a refill. The event time is the first
   local observation. Ordinary rollovers and the rolling short windows of
   Kimi and OpenCode Go are excluded. A sleeping or offline Mac can miss
   an event. Reading the route starts no provider request.
3. **Platform announcements.** The optional public feed supplies external
   reports and 24/48-hour estimates. The app correlates events with
   account readings locally. A public forecast can include a manually
   redeemable reset, depending on its scope. An announcement score describes
   confidence in an announced deadline. Neither number changes a personal
   countdown. [Sources, forecast scope and credits](../worker/resets/README.md#evidence-and-credits)
   document the normalization.

The reset feed runs in a separate Worker. Dashboard or League deployments
do not deploy it. Neither running the app nor testing these calculations
requires deploying a Worker.

### Hosted application

The Cloudflare deployment uses:

- `/api/ingest` for bearer-authenticated snapshot writes;
- `/api/session` to exchange a viewer code for a secure cookie;
- `/api/usage` and `/api/history` for authenticated reads;
- D1 for current provider rows and bounded history.

The ingest route stores providers independently, so collectors can update at
different times. Hosted ingest prunes samples older than 31 days. Local SQLite keeps compacted history by default. The `/api/history`
response includes a `truncated` flag that is true when a limit cut off older
points within the requested range: 150,000 stored samples read, or 20,000 points
returned. Samples older than 48 hours are first averaged by the hour.

A provider that a snapshot no longer mentions keeps its last row. It shows as
stale, because another collector may still be the one that reports it; hide it
with **Manage**, or delete its row from D1.

## Normalized schema

A minimal provider looks like:

```json
{
  "id": "example-ai",
  "name": "Example AI",
  "shortName": "EA",
  "accent": "#8bb8ff",
  "state": "ready",
  "plan": "Pro",
  "source": "Example collector",
  "sourceKind": "custom",
  "updatedAt": "2026-07-24T12:00:00.000Z",
  "windows": [
    {
      "id": "weekly",
      "label": "This week",
      "durationSeconds": 604800,
      "usedPercent": 32,
      "used": null,
      "limit": null,
      "remaining": null,
      "resetsAt": "2026-07-27T00:00:00.000Z"
    }
  ],
  "balance": null,
  "message": null,
  "tokenEstimates": [
    {
      "basis": "quota_percentage",
      "periodId": "weekly_quota",
      "scope": "calibrated_quota",
      "estimated": true,
      "totalTokens": 3200000,
      "capacityTokens": 10000000,
      "usedPercent": 32,
      "windowId": "weekly",
      "models": [
        {
          "id": "example-subscription",
          "label": "Example subscription",
          "windowId": "weekly",
          "usedPercent": 32,
          "capacityTokens": 10000000,
          "estimatedTokens": 3200000,
          "countedInTotal": true
        }
      ],
      "assumption": "Weekly percentage multiplied by configured capacity."
    }
  ]
}
```

Prepaid sources add `"billing": "prepaid"` and `spend`. The local collector also
adds `gauge` (the rings), `passive` (nobody here asks for this reading) and, for
extra accounts, `accountKey`, `accountNumber` and `accountAlias`. Those fields
are for clients on this Mac and are not sent to the cloud.
[`lib/usage-types.ts`](../lib/usage-types.ts) describes the synced shape in full.

Around the providers, the local `/api/usage` answer carries `generatedAt`,
`collector` (host, version, state) and, once the first round has finished,
`branding` (the installation's name and mark) and `desktopShortcuts` (whether
the Gemini and Muse launchers are on). Before that, `generatedAt` is `null` and
those two are absent.

The sanitizer accepts up to 32 providers per upload. A provider ID must match
`^[a-z0-9][a-z0-9_-]{0,31}$`, or the provider is refused. Display fields are cut
to a fixed length, and up to eight windows and four token estimates are kept. An
estimate without its total, or a quota conversion without its percentage and
capacity, is dropped rather than shown as zero. Unknown properties are
discarded.

## Data minimization

| Boundary | Allowed | Rejected |
| --- | --- | --- |
| Adapter to local collector | Normalized usage plus in-memory credentials used by that adapter | Nothing is forwarded automatically |
| Collector to cloud ingest | Provider display fields, status, numeric usage, reset times, estimates | Tokens, keys, hostnames, paths, raw logs, messages |
| Cloud to browser | Sanitized current rows and history after viewer authentication | Ingest secret and provider credentials |

Hosted usage responses use `Cache-Control: private, no-store`; the local
collector sends `no-store`.

Bundled provider SVGs are static presentation assets and are never interpreted
as provider endpoints. The mapping from normalized provider ID to artwork is a
fixed local allowlist.

## Public/private boundary

The public repository contains the provider-neutral snapshot contract, not
machine-specific collectors or private account workflows. A private collector
can run anywhere appropriate and send only the normalized object above.
