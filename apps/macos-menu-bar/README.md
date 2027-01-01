# macOS dashboard and desktop widgets

[中文版](README.zh-CN.md)

<picture>
  <source media="(prefers-color-scheme: light)" srcset="../../docs/images/overview-light.png">
  <img src="../../docs/images/menu-bar-overview.png" alt="The overview in the app window, with made-up readings" width="880">
</picture>

- [Download the app](#download-the-app) · [Cards](#cards) ·
  [NextReset](#nextreset) · [Notch panel](#notch-panel) ·
  [Menu bar](#menu-bar) · [Desktop widget](#add-a-desktop-widget)
- [Sources](#choose-data-sources) · [Quota methods](#choose-a-quota-method) ·
  [Several accounts](#several-accounts-of-one-source)
- [Settings](#settings-in-the-app) · [Updates](#updates) ·
  [Language](#language)
- [Build and run](#build-and-run) ·
  [Demo and screenshots](#offline-demo-and-documentation-screenshots)

Open the app from Applications. The window lists its pages down the side: the
overview, each source, pay-as-you-go balances, history, reset
calendar, and four settings pages, **General**, **Display**, **Sync & Privacy** and **Sources**.
Drag the sidebar's edge to change its width, down to a strip of icons, and
double-click the edge to fit the names again. In the menu bar popover the
settings groups are tabs.

On first launch there is nothing to choose. The app starts in
**Local + Live Feeds** with **Allow provider queries** on, finds the tools
[already signed in on this Mac](../../docs/configuration.md#automatic-discovery)
and shows each ring as soon as it is read. A card says **Reading…** until then.
A note on Overview explains this and leads to **Sources**, where any source can
be turned off, and to the other modes. It is gone once you sign in to sync.
**Local Only** blocks provider requests.
A source set to **Passive** keeps using local files. **Reset news and
forecasts** stays off until you turn it on. Upgrades keep the mode you had,
sources you turned off and a decision to turn queries off.

BurnRings never asks Claude on its own. The Claude ring shows the figures Claude Code last
[saved for itself](../../docs/configuration.md#claude-saved-usage). Open
`/usage` in Claude Code to bring them up to date; after 45 minutes the card is
marked as old. If Claude Code has no status line, the app adds one to its
settings, so that it
[hands over its limits](../../docs/configuration.md#claude-keep-current) while
you use it in a terminal. A note on **Overview** says so first and has **Undo**;
after that the line is never added by itself again. With a status line of your
own, **Keep it current**, on the card and under **Sources**, does the same. The sign-in of [Kimi Code](../../docs/configuration.md#kimi-code)
often runs out within minutes of closing it. The card then keeps the last
figures, with their time, until you open Kimi Code again. An empty ring means
that there is no reading yet, and the card says what brings one.

**Display › Menu Bar & Notch** controls the optional menu bar icons and notch
panel. **Display › Advanced › Desktop widget readings** controls what an
installed widget can show.

The switch at the foot of the sidebar stops the collector and starts it
again. While it is stopped, nothing is read and the cards keep their last
readings. A collector you started yourself, with `npm run collector` for
example, is not the app's to stop: the app only stops reading it.

## Download the app

The app on the [release page](https://github.com/0xBigotry7/burnrings/releases/latest)
is `AI-Usage-Dashboard-Menu-Bar-<version>-adhoc.zip`. It runs on a Mac with
Apple silicon and macOS 14 or later. Node.js need not be installed: see
[below](#nodejs). Building from source requires Node.js 22.19+.

1. Unzip it and move the app to **Applications**. It is called BurnRings there.
2. Open it. The app is not signed with an Apple developer certificate, so
   macOS refuses the first time. Click **Done**. The blue button, **Move to
   Trash**, would throw the app away.
3. Open **System Settings › Privacy & Security** and scroll down to
   **Security**, to the line that names BurnRings. Click **Open Anyway**.
4. macOS asks once more. Click **Open Anyway** again, not the blue button, and
   enter your Mac's password. The app opens.

Get later versions [in the app](#updates). They open without these steps. macOS
refuses each new copy from a browser again, and the app's widgets leave the
desktop.

This line installs and opens the same app without these steps, and needs no
Node.js on the Mac:

```sh
curl -fsSL https://burnrings.com/install.sh | sh
```

`npx burnrings menubar` does the same where Node.js 22.13 or newer is installed.

A file downloaded by `curl` or `npm` carries no quarantine mark, and macOS
asks only about files that carry it. The address above serves a copy of
[`install.sh`](../../install.sh). The script checks the release's SHA-256 and
puts the app in `/Applications`, or in `~/Applications` when it cannot write
there; a copy that is already installed keeps its place.
When the Mac has no Node.js 22.13 or newer it fetches the one the app would
fetch. It asks for no
password and changes no `PATH` or shell profile. `--no-open` leaves the app
closed. `--uninstall` removes the app and that Node.js, and `--uninstall
--purge` also removes `~/.usage-hub`, the logs and the app's preferences.
If BurnRings is running while the script updates it, quit it and open it again
to use the new version.

### Node.js

The app reads your usage with a collector that needs Node.js 22.13 or newer. It
looks for one of yours first, and uses it whenever there is one. If there is
none, or only an older one, the app fetches the official Node.js 24 by itself:

- from `https://nodejs.org/dist/`, 28 MB on Apple silicon and 29 MB on Intel.
  Overview shows how far it is.
- The archive has to match the SHA-256 written in the app. If it does not, it is
  deleted and never started.
- Only the `node` program and its licence are kept, in `~/.usage-hub/node`.
  There is no password, no change to `PATH`, and no `npm` or `npx`.
- In **Local Only**, in Low Data Mode, and when the app was opened without a
  network, a button on Overview asks first.
- If the download fails, Overview says why. It goes on when the network is back.
- A Node.js you install yourself is found within a minute while there is none.
  With the copy already in use, yours takes over at the next start of the app.
  One that is too old is left as it is.
- An update of the app can bring a newer Node.js. It then replaces the copy, also
  one that `install.sh` put there, and removes the old one. This happens only in
  an online mode, as long as the old copy still runs the collector.

To remove the copy, delete `~/.usage-hub/node`.

## Cards

A card draws every limit that can stop your work as a ring, filled by what is
left. Limits on one allowance sit inside each other, the longest outermost. A
second allowance in the same plan, such as Claude models in Antigravity, gets a
smaller dial. Rings keep the source's colour whatever is left. When a limit
reaches the **Alert at** line, its number turns red and gets a warning sign. A
dot on the ring marks the share that would remain at an even pace. Hover over
the ring to compare, or hide the dots under **Settings › Display › Show time
markers on quota rings**. A gold diamond marks a Codex full reset announcement
scoring at least 80% when its deadline falls within the next 48 hours and
before this account's weekly reset. A historical probability alone cannot
trigger it. The marker clears when the announcement expires, its deadline
passes or this account's early recovery is confirmed.

The line under the reset bar goes by the plan's tightest limit and by how fast
it was spent so far:

| It says | When |
| --- | --- |
| Keeping pace | The limit lasts until its reset. |
| Burning fast, or Runs out ≈ 2 days early | It was spent clearly faster than its window passes. The estimate needs a tenth of the window to go by, or a limit that is already low. |
| At the alert line | Little is left, though it may well last. |
| Used up · back in 3d | Nothing is left until the reset. |
| Read 3 hours ago | The reading is too old to say. A number that was in order is grey. A low one stays red with its sign: until the reset there can only be less. |
| Updates from a Claude Code terminal | The reading is old and **Keep it current** is on. |
| Open /usage in Claude Code to update, or Open Kimi Code again to update | The same, for figures the tool saved itself. Their age is in the line below. |

BurnRings doesn't ask Claude Code by itself, and can't ask Kimi Code once that
sign-in has run out. When their figures are old, nothing is wrong: the line is
grey, and **Collector** at the top still says "Collecting normally".

Below it is what was used today. A plan in order has no status dot.

| To | Do this |
| --- | --- |
| Choose which limit the reset bar counts down | Click its ring or its line. The bar moves on by itself after 5 seconds and holds still under the pointer. |
| Change the big number and the main dial | Drag its lines into another order; the first one leads. |
| Move a card | Hold it for a moment, then drag. The others make room. |
| Switch the dial's arrangement | Click the dots at the foot of the card. A card with only one arrangement has none. |
| See everything about a source | Click the card. |

A source without a limit shows its token count instead. Balances you top up,
such as DeepSeek and OpenRouter, are listed under the cards with what was
spent over seven days and, once the readings span a day, roughly how many days
are left.

Some marks move while the pointer rests on the card: those of Claude, Codex,
Grok Build, Antigravity and OpenCode the way they do in their own products, and
DeepSeek's whale with a swim of ours. **Reduce motion** in System Settings keeps
every mark still.

<img src="../../docs/images/source-detail.png" alt="A source's page: rings, limits and reset times, where its card appears, and a seven-day trend" width="880">

A source's page adds the pace you are on, its trend over 24 hours, 7 days or
30 days, and the tokens recorded on this Mac. **Overview** shows token totals and **History**
compares sources side by side. The collector keeps detailed
readings for 31 days and compacts older readings into hourly buckets by
default. Set `USAGE_HUB_HISTORY_DAYS` to a whole number of days (at least 31)
to limit retention.

## NextReset

**NextReset** in the sidebar (and the calendar button in the menu bar
popover header) tracks weekly, monthly, and 5-hour deadlines separately. It
lists upcoming resets for your connected accounts alongside early recoveries
and refills confirmed in this Mac's local history over the past 30 days. It
needs no network access of its own.

Choose a network mode with public feeds to see **Settings › Sync & Privacy ›
Online features › Reset news and forecasts**. Local Only hides online features.
While the feed is enabled and collecting, the app requests
`https://resets.burnrings.com/v1/resets.json` roughly every five minutes.
The service sees your IP address and receives no accounts, usage, or
credentials. It adds corroborated announcements (from SI Resets, AI Resets, and
codex-reset.com) and 24- or 48-hour historical baseline probabilities without
changing your personal account countdown. See
[account resets and public forecasts](../../docs/architecture.md#account-resets-and-public-forecasts)
and the [public feed details](../../worker/resets/README.md).

## Notch panel

<img src="../../docs/images/notch-panel.png" alt="The open notch panel: a row of cards on black" width="880">

The panel has one setting for screens with a notch and one for screens
without, under **Settings › Display › Menu Bar & Notch**. Both are off to begin with.

| Setting | Screen with a notch | Screen without a notch |
| --- | --- | --- |
| Always | Shows each plan beside the notch in turn. Rest the pointer there to open every card. | The same, on a black stand-in for the notch in the middle of the menu bar. |
| On hover | Shows nothing until the pointer goes to the notch. | Shows nothing until the pointer is pushed against the middle of the top edge. |
| Off | Never shows on these screens. | Never shows on these screens. |

With several screens connected, the panel stays on the one with the notch and
opens on another when the pointer is pushed against the middle of its top
edge.

The open panel has its name in the top left corner. Beside it stands one
sentence about the plan that needs a thought most, such as "Codex runs out 5
days early · 9% left", and nothing while every plan is in order. With more
plans than fit, a count such as 1–5 / 6 says which cards are in view.

**Size** scales the panel; the window always keeps its own size. In light mode
the open panel keeps only a strip as high as the notch black and lays the
cards on glass below it. While the dictation app Blurt is listening, the
readings beside the notch fade out to leave it the room.

## Links

The app answers three links, which the desktop widget uses and a shortcut or
a script can open too:

| Link | Opens |
| --- | --- |
| `aiusage-dashboard://notch` | The notch panel, for a few seconds. With the panel switched off, the dashboard |
| `aiusage-dashboard://pool/<id>` | A small window with one source's limits; `<id>` is the source's id, such as `codex` |
| `aiusage-dashboard://settings` | **Settings › Display** when widget readings are disabled under **Advanced**, otherwise the dashboard |

Any other `aiusage-dashboard://` link opens the dashboard.

## Menu bar

**Menu bar icons** puts up to six plans in the menu bar, each with its mark
and the share left. `*` marks an old reading and `—` a plan with none. Beside
a notch there is little room, and macOS hides an item that doesn't fit, so
there it shows only the plan with the least left. Click it for the same cards,
reset calendar, source pages and settings as in the window. Pay-as-you-go balances
and history have pages of their own only in the window, which **Open
Dashboard** at the foot of the panel brings forward. **Web dashboard** appears
beside it while the dashboard installed from npm is running.

## Several accounts of one source

For Codex, the default setup also looks for separate local homes such as
`~/.codex-work`. Each detected home with usable session counters gets a
numbered card. Switching sign-ins inside one folder leaves one set of logs.

In **Display → Card order**, drag each account separately. Click the pencil
to set a name for this Mac, or clear it to restore the default. Local names
stay out of sync payloads and shared cards. Adjacent accounts of the same
source stack by default. Drag another source between them to separate them.
The card in front is read as usual, and the others show their top edge behind
it. Point at the edge to open the stack. In the window it opens like a hand of
cards, to the side of the cards' marks and over the sidebar if need be; in the
notch and menu bar panels it opens downwards. Click a card to bring it to
the front. A click on the one in front opens its account in the window, and
closes the stack elsewhere. Scroll when there are more cards than fit. A number
on the source's mark tells the accounts apart.

Right-click an account in the window's sidebar or on its card to rename it, or
use the pencil at the top of its page. The cards synced from another computer
carry its mark. The page of such an account names the computer, for all its
cards, and sets the mark: a cloud, a kind of computer or the logo of its system.

The window's sidebar groups the accounts of one source, and the cards synced
from one computer. Click a group to close it or open it again. A closed group
still has the sign of an account at the alert line. Pay-as-you-go sources are a
group too, each with its balance. Right-click one there to rename it.

**Show in**, on an account's page and in the same menu, chooses where its card
appears: the overview, the notch panel, desktop widgets and the menu bar. The
menu of a group sets it for all its accounts. Pay-as-you-go accounts have the
choice in the sidebar's menu only. A hidden account is read as before and still
notifies. The sidebar, **History** and the web page always have it, but the
summary above the cards counts only the plans shown there.

To add a Claude Code, Codex or Grok account, choose it under **Sources → Add
source → Another account**, or open the source's details and choose **Add
account…**. Each account signs in to a folder of its own. Copy the command into
Terminal, sign in, then choose **Add account**. If an account is already signed
in to another folder, choose that folder instead. The details also list the
added accounts and can remove one. Its folder, sign-in and history stay. For
other sources and layouts see
[configuration](../../docs/configuration.md#several-accounts-of-one-source).

## Settings in the app

| Page | What it sets |
| --- | --- |
| General | Language, launch at login, quota alerts (5% to 50% remaining), sign-in and reset notifications, updates, version, user guide and issue reporting |
| Display | Theme, time markers, menu bar icons, notch panel and card order. Expand **Advanced** for card tint, reset bar rotation and widget readings |
| Sync & Privacy | Network mode, outbound data preview, provider queries, reset news, [BurnBoard](../../docs/league.md) visibility and cloud sync |
| Sources | What each source reads, how, and whether it is working |

Under **Sync & Privacy**, choose **Connect account…** and sign into the same
BurnRings account on both Macs. After GitHub or Google the browser returns to
the app by itself. From then on daily token totals, remaining quotas and
prepaid balances sync, including when the window is closed. Each Mac shows the
other's rings, and **All my devices** on Overview adds up both for today and
this month. **Sync across my devices** pauses this Mac. A computer that was
lost or sold can be [signed out](../../docs/cloud-sync.md#remove-a-computer)
under **Linked devices**. There is no need to
open BurnBoard or keep extra history. Opening the sign-in changes nothing. In
another network mode its buttons switch to Cloud Sync, and back if you do not
finish. From the menu bar panel it opens in the window. After the first download, the Mac refreshes just the
days and hours that changed when the service supports it. A Mac connected with
an earlier version [keeps its settings](../../docs/cloud-sync.md#computers-connected-before-this-version). Each Mac reads its own
sources. Keep each Mac's provider credentials and settings on that Mac.
A plan used on both Macs is [one card](../../docs/cloud-sync.md#what-the-cards-mean)
with the newer reading. Automatically detected local
tools with empty logs stay in **Sources** until they have a reading. A measured
zero, a read error or a source you explicitly enabled stays visible.

Sharing with BurnBoard is a separate choice. For a machine without the
desktop app, see the [headless agent](../../docs/headless-agent.md).

An alert fires once per limit and cycle, and only after you allow
notifications. **Report a problem…** opens a GitHub issue with the versions
and each source's state filled in; nothing is sent until you submit it.

## Updates

Automatic update checks require a network mode with public feeds. Under
**General › When a new version is out**, choose to be reminded, to have it
installed, or to look only on request. A reminder is a notification, which
macOS asks you to allow when the first new version is found; the new version
also appears as an unobtrusive one-click update pill in the window sidebar,
notch footer, popover header, and under **General** with live download progress.
Installing by itself waits until none
of the app's windows is open, needs the app in a folder you can change, and
does not try a version again after it failed; **Update now** still does. An
update is installed only if it
matches the checksum published with it, is this app at the announced version,
and passes a signature check. The old copy is put back if the new one doesn't
open. A copy built with `npm run build:menubar` never
installs updates by itself, because that would replace your build; it only
reminds you. Set `USAGE_HUB_UPDATE_REPO=owner/name` when building to follow a
fork's releases instead.

Only published releases count. Commits on `main` and open pull requests don't
show up as updates.

## Language

The app follows the system language when it speaks it: English, Simplified
and Traditional Chinese, Japanese, Korean, Arabic (right to left), Spanish and
French. Pick one under **General › Language** to override. It switches in
place. Dates follow the language too, in the Mac's own format, such as a 24-hour
clock, when the Mac speaks the same one.

The English wording is the lookup key (`tr()` in `Localization.swift`,
tables in `Translations.swift`), so a string with no entry, such as a note the
collector sends, shows up in English rather than blank. Adding a string to the
UI means adding its translations too; `LocalizationTests` fails if one
language has an entry the others don't.

## Add a desktop widget

1. Install the built app in Applications and open it once.
2. Control-click the desktop, choose **Edit Widgets**, and search for
   **BurnRings**.
3. Drag a small, medium, or large widget onto the desktop. Use its system
   context menu to resize or remove it.

Small shows the plan that needs a look first: its rings, what is left of its
tightest limit, how that limit is doing and when it is renewed. Medium and
large list up to three and six plans in the same order, each with a ring around
its provider's mark, under a sentence about the first one. Plans that are used
up or low come first, also when their reading is old: until the reset there can
only be less. Among plans that are in order, old readings come last. Large also
has the plans' other limits and up to three pay-as-you-go balances. A single
plan is shown by itself in every size, and two in a large widget one above the
other. Click a plan to open its details in a small window of its own, with its
product readings where available.

The widget calls a limit low at 20% left. The app's **Alert at** setting is out
of its reach. In the background macOS can draw widgets in a single colour; the
warning sign, the clock and the words say the same there.

WidgetKit schedules updates and may defer the requested 15-minute refresh.
Between two readings the widget moves its countdowns on by itself. A reading
that was current when the collector gave it counts for 90 minutes. After that,
or when the collector itself has had nothing newer for a while, the plan gets a
clock and says how old its reading is. While the collector is stopped, or takes
its first readings after a start, the widget keeps its last reading, marked the
same way, and leaves out limits that have been renewed since. Switching
**Desktop widget readings** off hides readings on the next system reload.
Placement and removal belong to macOS.

The widget speaks the language chosen in the app, or the system's while the
app follows it. Its description in the widget gallery is shown by macOS, which
may keep the language the widget was first registered in.

The order of the cards (drag them in the app, or use **Settings › Display › Card order**)
is the app's own and isn't shared with the widget.

## Choose data sources

Open **Sources** to set each source to **Automatic**, **On**, or **Off**.
Automatic checks local folders, snapshots and configured keys. Codex, Claude
Code, Kimi Code and Antigravity can report token counts from local sessions.
OpenCode, historical Gemini CLI sessions, Qwen Code and Command Code also report
local token counts. BurnBoard shows tools with local session files or saved
counts, including supported ZCode v2 databases. Use **Add source** to select
other supported tools. An empty folder alone does not add a tool to the report. A token log alone does not establish a quota. Grok Bot can supply a
personal weekly reading directly from its cache. On
enables the selected adapter and displays its supported connection fields.
Select a local CLI, a client profile or snapshot, or enter a provider API
key as indicated. Sign in using the corresponding provider app or CLI first
when its adapter requires a signed-in session. This dashboard does not
perform those sign-ins. Off skips the adapter.

Gemini and Muse launchers are independent opt-ins for installed apps.
A Muse manual snapshot is a separate source. The optional Claude per-model
reader requires a signed-in account that reports that limit. One Grok Build
card covers the Grok subscription, including the desktop app formerly called
Cursor.

Preferences, including any entered API keys and the language the widget
should speak, stay in the owner's local
`~/.usage-hub/desktop-connections.json` with mode 0600. API keys are stored
in that file in plaintext. There is no web API for writing connection
settings. The sandboxed widget reads only a minimal local quota summary
from `http://127.0.0.1:4317/api/widget` and receives no credentials.

## Choose a quota method

Open **Sources → Edit** for Codex, Claude Code, Grok Build, Antigravity or
Kimi Code. **Collect** controls whether a source runs. **Quota** controls how
an enabled source reads its limits. Selecting a method switches Automatic to
On so a local file works without a configured account. Save to apply.
The global **Allow provider queries** switch takes precedence over these
settings. With it off, BurnRings reads only local files for provider data.

| Method | What happens on each collector cycle or manual refresh |
| --- | --- |
| Default | For the five sources above, prefer recent local quota data as in Hybrid. Fall back to the tool or sign-in found on this Mac, or the reader you configured. Claude is asked only if you configured that. Other sources keep their existing behavior. |
| Passive | Read local data only. Show the original timestamp or a waiting state. Never probe the provider executable, read sign-in credentials or query the provider for that source. |
| Hybrid | Prefer valid local readings for 10 minutes (45 for Claude), with the early checks below. Otherwise allow the configured account query with its usual cache and retry policy. If that fails, keep a still-valid older local reading with a warning. |
| Active | Use the existing account reader for quota. Local token totals remain independent. |
| Collect → Off | Skip the source and hide its card. |

At startup each ready account can appear while slower sources finish. The
primary Codex account can also show a recent quota before its totals arrive.
The app checks for late cards with local reads only. Codex, Claude Code,
Kimi Code and Antigravity can [reuse local counters](../../docs/configuration.md#local-log-caches)
across updates. BurnBoard can reuse parsed files without saving history.
With daily counters enabled, BurnBoard opens the last completed report for
the current selection while it refreshes in the background. A cancelled read
leaves that preview intact. Sharing uses the finished report.

Use **History** in the sidebar to review remaining quota and resets. For
token counts, open **BurnBoard** from the sidebar. **My usage** includes
trends, daily records and model details. **Leaderboards** opens on the
current month. With public downloads enabled, select **This week** to load
all Tokscale pages from Monday UTC. The same local trial rank, **Near me**
and search controls work across all four periods. Select a handle to open the
[public profile](../../docs/league.md#tokscale-public-standings).

In **Achievements**, select a badge to see its goal. Drag the line art to
rotate it in 3D, or focus it and use the arrow keys. The native report and
exported cards show the same design from the starting angle.

In **My circles**, creating or joining a private circle starts automatic ranking.
Existing members can choose **Enable automatic ranking** per circle. BurnBoard
combines local Overview counters with eligible synced usage for the UTC day
and month without scanning logs again. **My usage** and trial ranks also
include synced sessions. [Cloud Sync](../../docs/cloud-sync.md#what-the-cards-mean)
explains what happens when only quota readings are available. Members see exact token counts with no minimum usage. If some
logs are incomplete, the comparison uses the tokens counted so far. Two scores
unlock the comparison. Larger circles show the leading members and your position.

Keep **Cloud Sync**, BurnBoard and collection enabled. While the Mac app
runs, it checks combined usage about once a minute, even with the window closed.
A visible circle checks standings about every 15 seconds while scores change.
Checks slow to once a minute when the standings stay the same. You can pause
updates without deleting scores. Withdrawing a score also pauses updates in
that circle. Automatic updates preserve manual scores. See
[circle privacy and older scores](../../docs/league.md#circles-and-open-league).

In Default or Hybrid mode the default AGY and Grok accounts can use the
official CLI once a native reading is eight minutes old. This
leaves time to refresh before the stale indicator. A failed early query
keeps the original time. Additional accounts, explicit AGY imports and
alternate Grok homes skip the early check.

Use **Passive** when contacting the provider is unacceptable. **Hybrid**
can send a request immediately on save if no recent reading exists. Saving
does not cancel requests already in progress. A refresh can check other
enabled sources too. These choices control this collector only. They do
not disable the provider app's own activity or independently configured
dashboard sync. Use a matching collector build because older collectors
do not understand the method field.

| Source | Passive input |
| --- | --- |
| Codex | Latest valid account quota in a local session’s `token_count` event under the selected Codex data folder. Review-specific limits are ignored. Use separate folders for separate accounts. |
| Claude Code | The figures Claude Code [saved for itself](../../docs/configuration.md#claude-saved-usage), or the [status-line snapshot](../../collector/claude-statusline.mjs) selected in the editor, or what [Keep it current](../../docs/configuration.md#claude-keep-current) lets it hand over, whichever is newest. Hybrid reads the snapshot only. Passive and Hybrid suppress the separate Fable reader so it cannot start another account query. |
| Grok Build | The [Grok Bot weekly cache](../../docs/configuration.md#passive-grok-bot) for one personal account. The newer `.kblob` takes precedence over `.blob`. Ambiguous profiles, team seats and expired caches are ignored. |
| Antigravity | [Set up the AGY status line](../../docs/configuration.md#passive-antigravity) to read Gemini five-hour and weekly quotas directly during interactive sessions. Existing JSON files with `capturedAt` and a saved `agy usage` report also work. |
| Kimi Code | A JSON file containing `capturedAt` and `report` (saved usage response object). |

For Antigravity, leave the snapshot field blank to read
`~/.usage-hub/antigravity-quota.json`. A non-interactive session may leave
the previous reading unchanged. Kimi needs a file from a trusted local
process. Use the same account for local data and any active fallback.
The collector cannot verify that the two accounts match.

For example, a Kimi snapshot with synthetic data looks like this.

```json
{"capturedAt":"2026-01-01T00:00:00Z","report":{"usage":{"used":2,"limit":10}}}
```

## Build and run

Run from source, in two terminals:

```bash
npm run local       # the collector and the web dashboard
npm run menubar     # the app
```

The app run this way has no collector of its own. `npm run collector` starts
one without the web dashboard.

Build a standalone `.app`:

```bash
npm run build:menubar
open "dist/AI Usage Dashboard Menu Bar.app"
```

The build reads its version from the root `package.json`, bundles the loopback
collector and SVG provider logos, and applies an ad-hoc signature so native
login-item registration can work for local builds. The packaged app bundles the
collector's JavaScript but not a Node.js runtime: it starts the collector with
your installed Node.js 22.13 or newer, searched in `USAGE_HUB_NODE` (if set),
the Homebrew, MacPorts and `/usr/local` paths, nvm, mise, asdf, Volta, nodenv
and fnm installs, the login shell's `PATH`, and last
`~/.usage-hub/node/bin/node`, the [private copy](#nodejs). That copy runs the collector
only: its folder goes last in the `PATH` of the tools the collector starts, so
`codex` or `gemini` keep the Node.js they would find without this app. A login
shell reads `~/.zshenv`,
`~/.zprofile` and `~/.zlogin` but not `~/.zshrc`: if Node is added to `PATH`
only there, set `USAGE_HUB_NODE` or move the line to `~/.zprofile`. Until
there is one, Overview and the popover show what is being done, and the menu bar
item shows only `AI`; collector output is logged to
`~/Library/Logs/AIUsageDashboard/collector.log`. Keep the app in
`/Applications` before enabling **Launch at login**. macOS may ask you to
confirm it under **System Settings › General › Login Items**.

The packaged app probes only its loopback `/healthz` endpoint every 15 seconds.
If its owned collector exits, it restarts it with bounded backoff; a healthy
collector already listening on port 4317 is adopted instead of duplicated.
Provider request cadence and backoff remain controlled by the collector itself.

The application requires macOS 14 or newer.

## Offline demo and documentation screenshots

```bash
npm run menubar -- --demo
node scripts/capture-menu-bar-preview.mjs
```

`--demo` is handled before collector startup and before session or API access.
It shows made-up cards of every shape in a window of its own and disables
account settings. More flags help when checking a layout:

| Flag | Effect |
| --- | --- |
| `--demo-page settings` | Opens `overview`, `tokens`, `history`, `resets`, `prepaid`, `settings`, `general`, `display`, `sync`, `sources`, `onboarding`, `inspector`, `connect`, or a source's id. Unknown names exit with code 2. BurnBoard needs a collector and has no demo page |
| `--demo-sync connected` | With `--demo-page sync`, draws the account section as `connected`, `paused`, `uploading` (a long first upload), `offer`, `expired` or `removed` (signed out on another computer). `removing` opens the question before another Mac is removed. With `-onboarding.mode.v1 cloudSync` as well, Overview shows another Mac's cards and the total of all, or the notice of an ended sign-in. With `--demo-page connect`, `waiting` draws the sheet while the browser is open |
| `--demo-updates` | Marks a newer version of Claude Code and OpenCode |
| `--demo-claude-line own` | For **Keep it current**: `due` and `added` draw the note before and after the line was added. With `own` there is a status line already, with `blocked` an organization decides about it, and with `changed` it was edited before **Undo** |
| `--demo-reset-feed` | Populates **NextReset** and ring notices with simulated public announcements and forecasts, with no network request |
| `--demo-width 640`, `--demo-height 1400` | Set the window's width and height in points; a tall window shows what a page keeps under the fold |
| `--demo-state full` | Shows another set of sources: `empty` (nothing found yet), `first` (two sources still taking their first reading), `unopened` (tools that only have to be opened once), `old` (saved figures from a while ago), `trouble` (a stale reading, a rejected sign-in, a source awaiting setup, a limit used up) or `full` (three accounts, long names, every token layer, three balances) |
| `--demo-node downloading` | With `--demo-state empty`, draws Overview of a Mac without Node.js: `asking`, `downloading`, `unpacking`, or why it waits: `offline`, `unreachable`, `refused`, `mismatch`, `noRoom`, `unusable` |
| `--demo-appearance light` | Draws it `light` or `dark`, whatever the Mac is set to |
| `--demo-export /tmp/shot.png` | Writes the window to a PNG and quits |
| `--demo-menu-bar all` | With `--demo-export`, the picture is of the menu bar item instead; `notched` draws the one plan it shows beside a notch |
| `--demo-export-notch /tmp/notch.png` | Writes the open notch panel to a PNG and quits; add `--demo-notch-ears` for the closed one and `--demo-plain-screen` for a screen without a notch. The picture is always the dark panel, whatever `--demo-appearance` says: the light one lies on glass, which only a real screen draws |
| `--demo-script steps.json` | In a debug build: plays clicks, hovers, drags, scrolling and keys against the window, writes what happened, and quits; `--demo-script-output dir` says where, in place of the script's own folder |
| `-appLanguage ar` | Uses that language |

With `USAGE_HUB_DEMO_UPDATE=9.9.9` in the environment, a demo offers that
version as an update, so the offer can be drawn without a release.

```bash
for lang in en zh-Hans ar; do
  apps/macos-menu-bar/.build/debug/UsageMenuBar --demo --demo-page settings \
    --demo-export "/tmp/settings-$lang.png" -appLanguage "$lang"
done
```

A script is a JSON list of steps. A step acts on an element it names as the
accessibility tree does, or at a place in points from the top-left corner of
the window's content:

```json
[
  {"do": "tree", "file": "overview.json"},
  {"do": "page", "id": "display"},
  {"do": "click", "contains": "Advanced", "via": "accessibility"},
  {"do": "click", "label": "Cycle reset bar", "role": "AXCheckBox", "via": "accessibility"},
  {"do": "export", "file": "display.png"}
]
```

```bash
apps/macos-menu-bar/.build/debug/UsageMenuBar --demo -appLanguage en \
  --demo-state empty --demo-width 1160 --demo-height 850 \
  --demo-script steps.json --demo-script-strict --demo-script-output /tmp/run
```

| Step | Fields |
| --- | --- |
| `tree` | `file`, a name ending in `.json`. Writes the accessibility tree of the app's windows, with the window's place on the screen, the pointer's, and any part that another app covers |
| `export` | `file`, a name ending in `.png`. A picture of the window with the menus, tooltips, popovers and notch panel open over it |
| `expect` | An element, and any of `exists`, `selected`, `enabled`, `focused`, `checked` (true or false) and `value` (text, or a number with `within` for how near). Fails when the element is not so after `timeout` seconds (1) |
| `click` | A target; `count`, 1 to 3; `button`, `left` or `right`; `via`, `event` or `accessibility` |
| `hover` | A target |
| `drag` | `from` and `to`, a target each; `hold`, the seconds between the press and the first move (0); `steps`, 1 to 200 (12) |
| `scroll` | A target; `dx` and `dy` in points, a negative `dy` to move the content up |
| `key` | `key`: `tab`, `return`, `escape`, `space`, `delete`, `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `f1` to `f12` or one character, after any of `cmd`, `shift`, `alt` and `ctrl` joined with `+`, as in `shift+tab` |
| `type` | `text` |
| `page` | `id`, as `--demo-page` takes it |
| `resize` | `width`, `height` or both, in points |
| `move` | `x` and `y`: where the corner of the window's content goes, in points from the top-left corner of the main screen |
| `appearance` | `value`, `light` or `dark` |
| `notch` | `open`, true or false |
| `wait` | `seconds`, 0 to 60 |

A target is a place, `x` and `y`, or an element. An element is named by any of
`label` (the whole of its label, title or text, in the same case), `contains`
(a part of it, in either case), `identifier`, `role`, `subrole` and `help` (a
part of its tooltip), with `index` from 0 where several match and `offset`
(`{"x": 20, "y": 0}`) to act beside its centre. Every step also takes
`"required": true` and `settle`, the seconds to pause afterwards (0.35 after a
step that acts).

A step fails where it would have done something else than it says: a press on
a disabled control, on an element that has scrolled out of view or lies under
another window of the app, or at a place outside the window. Places are points,
and a picture has two pixels to the point on a Retina screen.

The run writes its pictures and trees, and `run.json` with what each step
found, into the script's own folder unless `--demo-script-output` names
another; a file already there under the same name is replaced. It prints a
line for each step. A step that fails is recorded and the run goes on, unless
the step is `"required": true`. The exit code is:

- 2 when nothing was played: the script cannot be read or has a mistake, which
  is named with its step; the output folder cannot be written; or another
  script is playing.
- 1 when the run was cut short: a required step failed, the window was closed,
  the app quit, or the run was stopped from outside.
- 0 otherwise, also when other steps failed. With `--demo-script-strict` that
  is 1 as well.

The mouse and key events are made inside the app, so a run needs no
Accessibility or Screen Recording permission. It does move the pointer on the
screen, because hover and the card drags go by where the pointer really is, and
it takes the keyboard for its window. So one script plays at a time on a Mac;
`--demo-script-wait 120` waits up to that many seconds for its turn. The
pointer is put back at the end, and so are the preferences a script changed,
by the next run if this one was killed. Under a script the Display settings
answer, which a demo opened by hand keeps disabled with the rest: the other
groups hold the Mac's own settings and stay disabled.

Two computers on one Mac: a debug build started with `--live-scripts folder`, and
without `--demo`, runs with its own collector and real data, and plays each
script that is put into the folder as `next.json`. It stays open; `kill` quits it.
The page a sign-in would open is written to `browser.txt`. `USAGE_HUB_PORT` gives
app and collector another port than 4317. Give each one a `HOME` of its own, and
keep it away from this Mac's preferences and login items with `sandbox-exec`.

`node scripts/render-widget.mjs /tmp/widget zh-Hans` draws the desktop widget in
every size and state, light, dark and in one colour. Its frame and its one
colour come from the script and only resemble what macOS does.

The capture script draws the app's pictures in `docs/images`, in English and
Simplified Chinese, from the app's own demo; `league-cards.png` is the one
picture there it does not make. It never captures the desktop.
Run it again after changing the interface.

The public build contains no preconfigured remote host, SSH command, private
snapshot path, account cookie, or credential. Custom snapshot integration stays
an explicit user configuration; the UI does not require a remote machine.

Standalone presentation checks (no XCTest dependency):

```bash
swiftc apps/macos-menu-bar/Sources/UsageMenuBar/MenuPresentation.swift \
  apps/macos-menu-bar/Sources/UsageMenuBar/DemoData.swift \
  tests/menu-presentation-check.swift -o /tmp/menu-presentation-check
/tmp/menu-presentation-check
```

If the label is hidden, open **System Settings › Menu Bar › Allow in the Menu
Bar** and enable **BurnRings**.
