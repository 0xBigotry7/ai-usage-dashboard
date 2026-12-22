# macOS dashboard and desktop widgets

Open the app from Applications. The window lists its pages down the side: the
overview, each source, token usage and history, and the settings, which are
grouped into **General**, **Appearance**, **Other places** and **Sources**.
Drag the sidebar's edge to change its width, down to a strip of icons, and
double-click the edge to fit the names again. In the menu bar popover the
settings groups are tabs.

Under **Other places**, **Menu bar icons** is off by default, and **Desktop
widget readings** separately controls whether a placed widget can show quota
readings. The app creates no floating windows other than the notch panel.

The switch at the foot of the sidebar stops the collector and starts it
again. While it is stopped, nothing is read and the cards keep their last
readings. A collector you started yourself, with `npm run collector` for
example, is not the app's to stop: the app only stops reading it.

## Notch panel

The panel has one setting for screens with a notch and one for screens
without, under **Other places**. Both are off to begin with.

| Setting | Screen with a notch | Screen without a notch |
| --- | --- | --- |
| Always | Shows each plan beside the notch in turn. Rest the pointer there to open every card. | The same, on a black stand-in for the notch in the middle of the menu bar. |
| On hover | Shows nothing until the pointer goes to the notch. | Shows nothing until the pointer is pushed against the middle of the top edge. |
| Off | Never shows on these screens. | Never shows on these screens. |

With several screens connected, the panel stays on the one with the notch and
opens on another when the pointer is pushed against the middle of its top
edge.

## Several accounts of one source

A source's accounts share one place in the row. The card in front is read as
usual, and the others show their top edge behind it. Point at an edge to see
which account it is, and click to bring it to the front. A number on the
source's mark tells the accounts apart. See
[configuration](../../docs/configuration.md#several-accounts-of-one-source)
for how to add one.

## Updates

The app asks GitHub once a day whether there is a newer release. Under
**General › When a new version is out**, choose to be reminded, to have it
installed, or to look only on request. An update is installed only if it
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
French. Pick one under **Appearance › Language** to override; it switches in
place. The English wording is the lookup key (`tr()` in `Localization.swift`,
tables in `Translations.swift`), so a string with no entry, such as a note the
collector sends, shows up in English rather than blank. Adding a string to the
UI means adding its translations too; `LocalizationTests` fails if one
language has an entry the others don't.

## Add a desktop widget

1. Install the built app in Applications and open it once.
2. Control-click the desktop, choose **Edit Widgets**, and search for
   **AI Usage Dashboard**.
3. Drag a small, medium, or large widget onto the desktop. Use its system
   context menu to resize or remove it.

Small shows the connected quota pool with the least remaining allowance,
prioritizing fresh readings, and its reset time when available. Medium and
large show up to three and six pools. Click a pool to open the native details,
including its product readings where available. WidgetKit schedules updates
and may defer the requested 15-minute refresh. A stopped collector produces
an offline state. Switching **Widget updates** off hides readings on the
next system reload. Placement and removal belong to macOS.

The widget speaks the language chosen in the app, or the system's while the
app follows it. Its description in the widget gallery is shown by macOS, which
may keep the language the widget was first registered in.

The order of the cards (drag them in the app, or under **Settings › Cards**)
is the app's own and isn't shared with the widget.

## Choose data sources

Open **Sources** to set each source to **Automatic**, **On**, or **Off**.
Automatic follows existing collector detection and environment settings. On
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

Run from source:

```bash
npm run local
npm run menubar
```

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
the Homebrew and `/usr/local` paths, nvm, mise, and asdf installs, and finally
the login shell's `PATH`. If none qualifies, the menu bar item shows `AI ⚠` and
the popover explains what to install; collector output is logged to
`~/Library/Logs/AIUsageDashboard/collector.log`. `npm run menubar` development
still needs `npm run collector` in another terminal. Keep the app in
`/Applications` before enabling **Launch at Login**. macOS may ask you to confirm
it under **System Settings › General › Login Items**.

The packaged app probes only its loopback `/healthz` endpoint every 15 seconds.
If its owned collector exits, it restarts it with bounded backoff; a healthy
collector already listening on port 4317 is adopted instead of duplicated.
Provider request cadence and backoff remain controlled by the collector itself.

The application requires macOS 14 or newer.

### Choose a quota method

Open **Sources → Edit** for Codex, Claude Code, Grok Build, Antigravity or
Kimi Code. **Collect** controls whether a source runs. **Quota** controls how
an enabled source reads its limits. Selecting a method switches Automatic to
On so a local file works without a configured account. Save to apply.

| Method | What happens on each collector cycle or manual refresh |
| --- | --- |
| Default | Retain the existing provider behavior, including configured fallbacks. Older settings use this mode. |
| Passive | Read local data only. Show the original timestamp or a waiting state. Never probe the provider executable, read sign-in credentials or query the provider for that source. |
| Hybrid | Prefer a valid local reading up to 10 minutes old (45 for Claude). Otherwise allow the configured account query with its usual cache and retry policy. If that fails, keep a still-valid older local reading with a warning. |
| Active | Use the existing account reader for quota. Local token totals remain independent. |
| Collect → Off | Skip the source and hide its card. |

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
| Claude Code | Existing [status-line snapshot](../../collector/claude-statusline.mjs) selected in the editor. Passive and Hybrid suppress the separate Fable reader so it cannot start another account query. |
| Grok Build | A single personal Grok Bot weekly cache on macOS. Ambiguous profiles, team seats and expired caches are ignored. |
| Antigravity | A JSON file containing `capturedAt` (ISO time) and `report` (saved tab-separated agy usage output). |
| Kimi Code | A JSON file containing `capturedAt` and `report` (saved usage response object). |

The last two files must already be produced by a trusted local process.
The dashboard does not create a scheduled query to populate them. Keep the
account used for local data and any active fallback the same. The collector
does not join windows across readings or verify that two accounts match.

For example, a Kimi snapshot with synthetic data looks like this.

```json
{"capturedAt":"2026-01-01T00:00:00Z","report":{"usage":{"used":2,"limit":10}}}
```

## Offline demo and documentation screenshots

```bash
npm run menubar -- --demo
node scripts/capture-menu-bar-preview.mjs
```

`--demo` is handled before collector startup and before session or API access.
It displays six synthetic providers in a dedicated preview window and disables
account settings. `--demo-page settings` (or a provider id) opens it on that
page, `--demo-width 640` sets the window width in points, and
`--demo-export /tmp/shot.png` writes a PNG and quits without showing anything,
which is handy for checking a layout in every language:

```bash
for lang in en zh-Hans ar; do
  apps/macos-menu-bar/.build/debug/UsageMenuBar --demo --demo-page settings \
    --demo-export "/tmp/settings-$lang.png" -appLanguage "$lang"
done
```

The capture script renders only the app's own demo content
to `docs/images/menu-bar-overview.png`; it does not capture the desktop.
The demo uses illustrative values.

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
Bar** and enable **AI Usage Dashboard Menu Bar**.
