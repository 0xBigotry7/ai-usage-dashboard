# Configuration and deployment

## Requirements

- macOS or Linux;
- Node.js 22.13+ for the published CLI; the macOS app
  [fetches its own](../apps/macos-menu-bar/README.md#nodejs) when the Mac has none
- Node.js 22.19+ for the development and build tools in the lockfile
- logins or keys only for the providers you enable.

No provider is mandatory. One adapter can fail while the others continue.

In the macOS app, **Sources** covers everything a provider needs: which tool to
ask, which folder, which key. The variables below do the same for the collector
on its own, on Linux, and in scripts. A source set to **On** in the app uses the
app's values; one left on **Automatic** uses the environment.

- [Automatic discovery](#automatic-discovery)
- [Local dashboard](#local-dashboard) and one section per provider
- [Documented API adapters](#documented-api-adapters)
- [macOS app](#macos-app)
- [Optional Cloudflare deployment](#optional-cloudflare-deployment)
- [Custom and private collectors](#custom-and-private-collectors)
- [Environment reference](#environment-reference)
- [Disabling specific providers](#disabling-specific-providers)
- [Several accounts of one source](#several-accounts-of-one-source)

## Choose network access

On a new Mac, the app starts in **Local + Live Feeds** without asking first, so
that your rings appear right away. Overview says so until you dismiss it. In
**Settings › Sync & Privacy**, the online modes allow app updates, optional
public feeds and **Allow provider queries**, which covers the tools BurnRings
[finds](#automatic-discovery) and the sources you configure. An explicit
off choice persists across updates and mode changes. **Local Only** overrides
the switch while selected. **Passive** sources stay local in every mode.

On upgrade the app regenerates the collector policy from saved preferences.
An old generated `vendors: false` by itself may reflect the v1.2.2 default.
To keep queries off, use **Local Only** or turn off the switch in the app.
A missing local quota is a waiting state. Check the selected profile and the
last reading before changing a working CLI login.

Only **Cloud Sync** permits the account service, private dashboard traffic
and ranking submissions. Signing in switches to it and starts background sync
of token totals, quota readings and prepaid balances, which one switch pauses.
Publication is a separate decision. See [connecting two computers](cloud-sync.md#connect-two-computers)
or [running an isolated headless collector](headless-agent.md).

A standalone CLI without a Mac policy uses the tools it finds and the providers
you configured, and can contact vendors. To run the collector offline, use the Mac setting or create
`~/.usage-hub/network-policy.json` in a private directory before launch.

```json
{"version":1,"mode":"localOnly","vendors":false,"chosen":true}
```

The other modes are `localAndFeeds` and `cloudSync`. `chosen` says that somebody
decided on Local Only or on `"vendors":false`. The Mac app then keeps to it on
its first launch, and when its own preferences are lost. Without that mark it
starts as on a new Mac, because 1.4.1 and earlier wrote `localOnly` before they
had asked. The app manages this file when launched. It never needs another
machine’s login folders. External links, package installation and explicitly
launched standalone commands have their own network behavior.

## Automatic discovery

The collector looks for tools that are already installed and signed in, and
reads their quota without a path being typed. It looks again on every round, so
a tool installed later appears by itself.

| Tool | What is looked for | How its quota is read |
| --- | --- | --- |
| Codex | Session logs and `auth.json` in `~/.codex` | Limits in the logs. If they are missing or old, the stored sign-in is sent to `chatgpt.com` |
| Claude Code | `~/.claude/projects` and `~/.claude.json` | The figures Claude Code [saved for itself](#claude-saved-usage). Claude is not asked |
| Antigravity | The `agy` program, and `~/.gemini/antigravity-cli` as the sign that it is in use | `agy usage` |
| Grok Build | The `grok` program, and `~/.grok/auth.json` as the sign that it is signed in | Its billing request over ACP, `grok --no-auto-update agent stdio` |
| Kimi Code | The sign-in in `~/.kimi-code/credentials`: `kimi-code.json` for kimi.com, `kimi-code-env-0e4f99c69cc27850.json` for kimi.ai | It is sent to the site it was made at, `api.kimi.com` or `api.kimi.ai` |
| OpenCode Go | The `opencode` program, and its records as the sign that it is in use | OpenCode 2 reports the limits of the account it is signed in to, `opencode api --standalone GET /api/experimental/usage/limits` |
| OpenCode Go, where OpenCode can't report a Go plan | The Go key in OpenCode's own `opencode.db`, or `auth.json` of an older version | The key is sent to `opencode.ai` |

Folder settings such as `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`,
`KIMI_CODE_HOME` and `XDG_DATA_HOME` are followed.

What it does not do:

- It never searches the disk. These are fixed places. `agy` and `grok` are
  looked for only in `~/.grok/bin`, `~/.local/bin`, `PATH`,
  `/opt/homebrew/bin`, `/usr/local/bin`, `~/.npm-global/bin`, `~/.bun/bin` and
  the `bin` folders of nvm. A program of the same name that is not in a place
  its vendor's installer uses is ignored. `opencode` is looked for in
  `~/.opencode/bin`, `~/.local/bin` and `PATH`. If two different ones are there,
  none is started.
- It never writes to these files, renews a sign-in or keeps a copy. A key or
  token goes to its own vendor and is never logged, stored, synced or shown. An
  expired sign-in is left for its own tool to renew. `agy`, `grok` and
  `opencode` look after their own sign-in when they are started, as they do
  whenever you use them.
- It sends no prompt and opens no session. An `agy` or `grok` that was found is
  started for its quota alone: not for its version, and not to look for an
  update. Of `opencode` the version is asked too, to tell you about a newer one.
- A reading never changes what is installed. `grok` gets `--no-auto-update`,
  `agy` gets `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `opencode` gets
  `OPENCODE_DISABLE_AUTOUPDATE=1`. OpenCode also installs and updates the plugins
  your settings name whenever its server starts, and starts your MCP servers. For
  a reading it therefore gets an empty settings folder (`OPENCODE_CONFIG_DIR`).

Each vendor is asked every five minutes. A failed reading is tried again once
after three seconds, then after 2, 5, 10 and 30 minutes, or later when the
vendor asks for a longer wait. An `agy` that nobody is signed in to, and a saved
OpenCode Go key that is no longer accepted, are tried after 5, 10 and then every
30 minutes. Where OpenCode can't report a Go plan, it is not started again for 15
minutes. **Refresh** does not shorten these pauses, except after a sign-in or
a setting was at fault.

To turn it off: switch a source **Off** in **Sources** or name it in
[`USAGE_HUB_DISABLE_PROVIDERS`](#disabling-specific-providers), set a source to
**Passive**, turn off **Allow provider queries**, choose **Local Only**, or set
`USAGE_HUB_AUTO_DISCOVERY=0`. The last one stops the search for `agy`, `grok`,
`opencode` and its saved Go key, and leaves everything you set yourself. With
**OpenCode** switched off or **Passive**, its program is not started; a Go key it
saved is still used until **OpenCode Go** is off too. A path or key of
your own always wins. The [headless agent](headless-agent.md) uses only what you
configured.

`burnrings doctor` lists what was found and warns about each tool that has no
ring, with the step that brings it.

## First run, updates and removal

For the browser dashboard, run `npx burnrings@latest`. The browser talks
to this computer's collector. Use the URL the terminal prints. The default is
<http://localhost:3000>. Keep the terminal open, then use Ctrl-C to stop.
A collector that the Mac app was already running stays up.

| Symptom | What to check |
| --- | --- |
| No browser opened | Visit the printed address manually. For a terminal without a desktop, use `npx burnrings@latest --no-open` and open the page on the same computer. |
| Port 3000 is busy | Stop the other dashboard, or run `PORT=3100 npx burnrings@latest` and use the new URL. A collector started for another dashboard origin may need to be stopped first. |
| Collector unavailable | Check <http://127.0.0.1:4317/healthz> locally for `ok` and `version`. The reply can include this computer's name. Keep port 4317 for the built-in clients. Check which copy of the app is running before starting another one. |
| A card is empty | Check that the vendor's tool is signed in under the same user, then check **Sources** in the Mac app. A source may need an executable or key. A missing reading gives no evidence of a zero balance. |
| Mac app waits for Node.js | Overview says why and what it does. The app needs to reach `https://nodejs.org`, or a Node.js 22.13+ of your own; check `node --version` and `command -v node`. It supports an explicit executable path through `USAGE_HUB_NODE`. |

**Updating.** Stop a CLI instance, then run `npx burnrings@latest` again.
On an Apple silicon Mac with macOS 14+, `npx burnrings@latest menubar`
opens the copy in `/Applications` if one exists. That copy follows its own
update settings. Otherwise the command installs or upgrades the copy in
`~/Applications`. Quit and reopen an app that was running during the upgrade.
Review the [release and signing details](macos-release.md) for the ad-hoc
signature and the limits of automatic updates.

**Removing.** Stop the terminal command. For an app, turn off **Launch at
login**, quit it and move its installed copy to the Trash. If **Sources** shows
**Undo** for a Claude account, press it first: it takes BurnRings' line out of
Claude Code's settings. Running via `npx`
needs no global npm uninstall. The private files in `~/.usage-hub/` remain.
`install.sh --uninstall` removes the app and the Node.js that it or the app
fetched into `~/.usage-hub/node`; with `--purge` it removes `~/.usage-hub/` as well.
Keep them if you plan to reuse your settings and history. If you choose to
remove that data too, review the contents first. A configured Muse file,
provider sign-ins, hosted data and scores submitted to a community service
have their own storage and lifecycle.

## Local dashboard

To develop from a checkout, first quit any other collector on port 4317.

```bash
npm ci
npm run local
```

Open <http://localhost:3000>. The collector binds to `127.0.0.1:4317` unless you
set `USAGE_HUB_HOST` or `USAGE_HUB_PORT`.

Local private state:

| Path | Purpose |
| --- | --- |
| `~/.usage-hub/env` | Provider keys, token calibration, and cloud-sync settings; mode `0600` |
| `~/.usage-hub/usage.db` | Quota and balance observations, detailed for 31 days and then compacted |
| `~/.usage-hub/network-policy.json` | Mac mode and vendor permission, separate from any keys |
| `~/.usage-hub/kimi-last-reading.json` | The last limits Kimi reported, when, and a digest of the account; mode `0600` |
| `~/.usage-hub/claude-statusline.sh`, `~/.usage-hub/claude-limits/` | While [Keep it current](#claude-keep-current) is on: the script Claude Code runs, and the last limits it handed over; mode `0600` |
| `~/.usage-hub/claude-line-touched` | Empty. That line was added or taken out once, so it is not added by itself again |
| `~/.usage-hub/tool-updates.json` | The newest versions of installed command lines and when each was looked up |
| `~/.usage-hub/cloud-sync.json` | Private device session, cloud settings and cached results |
| `~/.usage-hub/local-key` | The [key](security.md#network-boundaries) the Mac app needs to change the sync, the plan costs or Claude Code's settings. If it is missing, the collector makes a new one; mode `0600` |
| `~/.usage-hub/league-history/` | Optional daily counters, session fingerprints, the last local report and older Codex archive counts |
| `~/.usage-hub/view-code` | Optional hosted viewer code; mode `0600` |
| `~/.usage-hub/desktop-connections.json` | Written by the macOS app: which sources are on, how each is read, folders, keys entered in the app (in plain text), the widget's language and the accounts it leaves out; mode `0600` |

### Codex

BurnRings checks the current profile's session logs for a recent quota
reading first. If it needs a newer reading, two account routes are available.

- **Codex answers (recommended)**: set `USAGE_HUB_CODEX_BIN` to the `codex`
  executable. The collector asks `codex app-server` for the account's rate
  limits, and Codex renews its own sign-in.
- **Stored sign-in**: without the executable, or when it doesn't answer, the
  adapter reads the existing `~/.codex/auth.json` and never modifies it. This
  works until that access token expires, and again once Codex has renewed it.

The local Token estimate scans `~/.codex/sessions/**/*.jsonl` and the archived
threads in `~/.codex/archived_sessions`, but parses only
`token_count`, `turn_context` model metadata, and the `session_meta` IDs and
relationship fields needed for fork/resume deduplication. The counting window
is reported twice: once from local midnight and once for the subscription quota
cycle embedded in the log events (or, when the logs name no current cycle, for
the trailing seven days, reported as such).
Replayed ancestor prefixes in resumed or forked rollouts are removed before
novel child turns are counted. Input and output form the total; cached input and
reasoning output are retained only as non-additive breakdowns.
Disable it with:

```bash
USAGE_HUB_CODEX_LOG_ESTIMATE=off npm run local
```

Set `CODEX_HOME` if the CLI data directory is elsewhere.

#### Local log caches

The collector checks the current files and recalculates totals for each time
window. It can reuse per-file counts across restarts under the data directory
(default `~/.usage-hub`). Each source and profile has its own cache.

| Directory under `cache/` | What is reused |
| --- | --- |
| `codex-v1/` | Weekly scan, quota events and fork ancestry |
| `codex-month-v1/` | Older files needed by a requested local cost report, with public model buckets and no quota windows |
| `claude-v1/` | Local counters with hashed message and session identifiers for supported model names |
| `kimi-v1/` | Kimi Code usage records from `wire.jsonl` |
| `antigravity-v1/` | Counts from stable conversation databases and one-way response fingerprints |

Codex, Claude Code and Kimi Code can resume after an append to a complete
JSONL file. An unsafe entry, unsupported label or missing cache may require
rereading a file. Antigravity reopens a changed database. An active SQLite
write-ahead log bypasses that cache. New rows may appear only after the CLI
writes them back to the main database. BurnRings never forces a checkpoint.

To rebuild, quit the collector and remove only the corresponding cache
directories. Sign-ins, original logs and saved BurnBoard counters are separate.
See [local history](league.md#local-history) for the behavior of wider scans.

#### Incremental Codex scans

The first scan builds a private cache under `~/.usage-hub/cache/codex-v1/`
(or `cache/codex-v1/` inside a custom `USAGE_HUB_DATA_DIR`). Each Codex
folder has its own entries. Later starts still check which files exist and
their metadata. Unchanged files need no log-body reads. Growing JSONL files
normally resume at the last confirmed newline after a short prefix check.

A changed compressed file, a partial final line followed by more data, a
failed prefix check or a damaged entry triggers a fresh read of the affected
file. Valid entries outside the current scan and its fork ancestry are removed
after successful scans. An unavailable cache falls back to normal collection.

If you edit and extend a log at the same time, changes between the sampled
blocks can be missed. Rebuild the affected Codex caches after such an edit.
Disabling Codex log estimates stops use of these disk caches. BurnBoard
can reuse existing entries. With daily retention enabled, its separate
[archive cache](league.md#local-history) holds counts for older files.

### Claude Code

No configuration is required. The adapter enables itself when
`~/.claude/projects` or `~/.claude.json` exists and reads the local Claude Code session logs
(`~/.claude/projects/**/*.jsonl`). Set `CLAUDE_CONFIG_DIR` if Claude Code
stores its data elsewhere; the logs are then read from
`$CLAUDE_CONFIG_DIR/projects`. Log collection needs no credentials. The
default method can also read the plan name stored for that profile. A
recent status-line quota avoids a separate account query.

Only the numeric per-message `usage` fields, model IDs, timestamps, and the
record IDs needed for retry deduplication are kept. A log line holds the whole
message, so its text passes through memory while the line is decoded; prompts,
replies, and tool output are never stored, exported, or shown. Entries logged
more than once for the same API call are deduplicated, and subagent turns are
included. Observed totals are reported twice: once from local midnight and once
for the trailing seven days. Logs say nothing about the plan's limits. Those
come from the figures below, and without them this adapter shows observed tokens
only and does not invent a quota window, percentage, or reset time. Disable the
log estimate with:

```bash
USAGE_HUB_CLAUDE_LOG_ESTIMATE=off npm run local
```

<a id="claude-saved-usage"></a>

#### Subscription quota

When Claude Code loads its plan usage, for example for `/usage`, it saves the
answer in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that is set).
BurnRings reads that entry: the 5-hour, weekly and Fable limits. One file is
opened, read-only. No program is started, no request is sent, and the sign-in
is not touched, so this cannot affect your Claude account.

- The reading is as old as the last time Claude Code loaded its usage, and the
  card shows that time. Working in Claude Code does not renew it; opening
  `/usage` there does. After 45 minutes the card is marked stale and says so. For
  a ring that stays current by itself, there is
  [Keep it current](#claude-keep-current).
- Until `/usage` was opened once, there are tokens and no ring. The card says so.
- A window that has reset since, and figures of another account than the one
  signed in, are not shown.
- The entry is not documented by Anthropic and may change with a new version of
  Claude Code. The ring then disappears; nothing else does.

<a id="claude-keep-current"></a>

#### Keep it current

Claude Code hands its remaining limits to a
[status line](https://code.claude.com/docs/en/statusline) after each reply in a
terminal. This is a documented feature: no sign-in is read, and Claude is not
asked.

**The Mac app adds the line by itself** if Claude Code's settings have no status
line. It says so first, in a note on **Overview** with **Undo**, and changes the
file only once that note is on the screen and no window lies over it. It does
this once: after **Undo**, or when you take the line out or replace it, it is not
added by itself again. It is also not added by itself

- if there is a status line already;
- for a further Claude account, or a folder set with `CLAUDE_CONFIG_DIR`;
- if Claude is switched off or **Passive**, or `USAGE_HUB_AUTO_DISCOVERY=0`;
- if an organization manages Claude Code on this Mac, hooks are switched off, or
  the settings are not valid JSON;
- if nothing shows that Claude Code is in use;
- by the command line or the browser version.

**Keep it current**, on the Claude card while its reading is missing or old and
always under **Sources**, adds it in the other cases, after a press. It is not
offered where one of the routes below is set up. On macOS and Linux it is also a
command:

```bash
burnrings claude-statusline        # what it would do, and whether it is on
burnrings claude-statusline on
burnrings claude-statusline off
```

- **What is written.** One `statusLine` entry in `~/.claude/settings.json`, or
  in `$CLAUDE_CONFIG_DIR`. The rest of the file stays as it was. A copy from
  before is beside it as `settings.json.burnrings-backup`, readable only by you.
  A file that is not valid JSON, is locked, or whose status line an
  organization decides about is left alone, and BurnRings says so. That includes
  rules an organization sends from Anthropic's servers, as soon as Claude Code
  has [saved them](https://code.claude.com/docs/en/claude-directory) here.
- **A status line of your own stays.** Your command is written into ours and
  gets the same input. Its output, colors and exit code are passed on. Without
  one, the line shows nothing.
- **What is kept.** The 5-hour and weekly percentages, their resets and the
  time, in `~/.usage-hub/claude-limits/`. The session, the folder and the cost
  that Claude Code hands over with them are not stored or logged.
- **Undo** puts back what was there before. A line you changed since is left
  alone. While the line is there, **Undo** is under **Sources**, also with
  Claude switched off.
- **If BurnRings is moved or deleted,** the line goes on without it and without
  an error, and your own status line still works. It runs a small shell script
  in `~/.usage-hub`, not Node.js, and keeps saving the limits there until that
  folder is gone. Press **Undo** before you remove BurnRings, or a Claude
  account from it, or the entry stays in the settings.

Where it cannot help:

- Claude Code hands limits over only in a terminal, on a Claude subscription
  and after the first reply of a session. The Fable limit is not among them; it
  still comes from the last `/usage`. Once that is 45 minutes old, the card dims
  this limit and says how old it is.
- A project or an organization with a status line of its own comes first. There,
  nothing arrives.
- With any status line, Claude Code stops showing some hints in its footer, such
  as `? for shortcuts`. The note and the button say so.
- Claude Code before 2.1.251 does not say when its last reply was. If it draws
  the line again later, the same limits count as new.
- After you sign in to another account in the same Claude folder, the limits of
  the one before are shown until the next reply or `/usage`.
- Your own command runs under a shell, not directly under Claude Code. This only
  matters to a script that looks up its parent process.

#### Subscription quota (opt-in)

Routes 1 to 3 ask Claude, and route 4 is set up by hand, so none of them is on
until you choose it. Routes 1 to 3 replace the saved figures above.

Routes 1 to 3 use your Claude sign-in, and with route 1 Claude Code can renew
it. Anthropic's [consumer terms](https://www.anthropic.com/legal/consumer-terms)
restrict automated access to its services, and its
[terms for Claude Code](https://code.claude.com/docs/en/legal-and-compliance) say
developers may not collect, store or intermediate Claude.ai credentials. Read
both before you choose one of these. Route 4 is a documented feature of Claude
Code and uses no sign-in.

Each reading carries the time it was taken, so a card that has not been
refreshed is marked stale instead of looking current.

1. **Claude Code fetches it** — set `USAGE_HUB_CLAUDE_BIN` to
   the absolute path of the `claude` executable. The collector starts Claude
   Code in its stream mode and sends one control request, `get_usage`: the
   structured data behind `/usage`, with the 5-hour, weekly and per-model
   limits. No prompt is sent, so no model is called and no quota is spent, and
   it still answers when the plan is used up. Claude Code owns the sign-in and
   renews it; the collector never reads a token. This also reads the Claude
   Fable limit, a ring on the Claude card. Claude Code marks the request
   experimental; if it changes, the card says that the CLI could not return usage.

   Claude Code runs in safe mode with built-in tools disabled, strict MCP
   configuration, and session saving disabled. Managed settings and
   policy-configured hooks still apply.

2. **A sign-in of its own, for route 1** — set
   `USAGE_HUB_CLAUDE_SIGNIN_DIR` to a folder such as `~/.usage-hub/claude-profile`
   and sign in there once:

   ```bash
   CLAUDE_CONFIG_DIR="$HOME/.usage-hub/claude-profile" claude
   ```

   then `/login`. The default sign-in is shared by every Claude Code process
   on the machine, including the sessions the desktop app starts, and any of
   them rewriting it can leave a stale token behind and end the session. A
   dedicated folder keeps the two tools apart. Session logs follow the
   selected sign-in folder unless you explicitly set `CLAUDE_CONFIG_DIR`
   for logs. Use separate folders for separate accounts.

3. **Stored token (older route)** — `USAGE_HUB_CLAUDE_OAUTH_USAGE=1` without
   the executable reads the access token Claude Code keeps (macOS Keychain, or
   `.credentials.json` elsewhere) and calls the usage endpoint with it. That
   token expires after a few hours and only Claude Code renews it, so this
   route goes dark whenever the terminal CLI has not been used for a while.

4. **Status line by hand** — the same as
   [Keep it current](#claude-keep-current), for a file of your own choice. The
   newest of these and the saved figures is shown. Point Claude
   Code's `statusLine` command at `node <collector>/claude-statusline.mjs`
   and set `USAGE_HUB_CLAUDE_QUOTA_FILE` to the snapshot path. The script
   reads that same setting, so it always writes where the collector reads. It
   only runs during terminal sessions. On a Mac without Node.js of its own, write
   `~/.usage-hub/node/bin/node` in place of `node`, [the app's copy](../apps/macos-menu-bar/README.md#nodejs).

### Grok Build and Antigravity

Sign in with each vendor's own command-line tool. BurnRings
[finds it](#automatic-discovery) in the usual places and asks it for the quota.
These commands do not send a model prompt. Set the path only for a program that
is somewhere else.

```text
USAGE_HUB_GROK_BIN=/absolute/path/to/grok
USAGE_HUB_AGY_BIN=/absolute/path/to/agy
```

Grok Build reports one limit for the whole Grok subscription, including the
desktop app formerly called Cursor. Antigravity reports two allowances, one for
Gemini models and one for the other models, each with a weekly and a 5-hour
limit. `agy usage` leaves out the plan's name; set `USAGE_HUB_ANTIGRAVITY_PLAN`
to show it.

For the default accounts in Auto or Hybrid, BurnRings tries the
official CLI when a native Grok Bot or AGY reading reaches eight minutes.
That leaves two one-minute polls before the ten-minute stale indicator.
Existing per-account rate limits still apply. A failed query keeps the
original reading and its time. Windows that have reset drop out independently.
The early check skips additional accounts, explicit AGY imports and alternate
Grok homes. Passive mode and Local Only never start a CLI for this check.

#### Grok Build token counts

Grok Build keeps the counters of every finished turn in
`sessions/<directory>/<session>/usage.json` under `$GROK_HOME`, `~/.grok` by
default. Newer versions run sessions through an agent host and write
`agent-host/sessions/<session>/usage.json` in the same folder. Both places are
read, and a turn found in both counts once. The Grok Build card shows these tokens beside the limit, for today and
for the current period. BurnRings reads the numbers, the model name and the time
of each turn, never the conversation. An additional account shows the sessions
in its own Grok folder.

A subagent's usage is already part of the session that started it, so its own
session is skipped. A forked session starts with a copy of earlier turns, which
count once. A turn counts when it ends. Usage on other devices, in the web app
and in Grok Bot covers the same limit but is not in these files. Set
`USAGE_HUB_GROK_LOG_ESTIMATE=off` to leave the files unread.

#### Passive Grok Bot

On macOS, set **Grok Build** to **On** and **Passive** in **Sources → Edit**.
Open Grok Bot to populate its personal weekly quota cache. BurnRings reads
`.kblob` and older `.blob` files directly. If both exist for the same account,
the new format takes precedence, even when it has expired. The collector
waits for a valid reading if the cache has expired, belongs to a team seat
or matches more than one account.

#### Passive Antigravity

Use the [official AGY status line](https://antigravity.google/docs/cli/statusline/)
to capture Gemini quotas during interactive sessions. No other usage tracker
is required. An already-running session may have loaded its settings before
the status line was installed. A new interactive session can pick up the hook.
BurnRings never restarts existing sessions.

1. In **Sources → Edit → Antigravity**, set **Collect** to **On** and **Quota**
   to **Passive**. Leave the snapshot path blank for the default location.
   **Hybrid** can run `agy usage` when a recent reading is missing.
2. Make sure the installed `burnrings` command is on AGY's `PATH`. Merge this
   block into `~/.gemini/antigravity-cli/settings.json`. If you already use a
   custom status command, keep it and pass the same JSON input to both commands
   in a wrapper. `stack_with_default` preserves AGY's built-in display only.

   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "burnrings agy-statusline",
       "stack_with_default": true
     }
   }
   ```

3. Start a new interactive AGY session. The command runs silently and saves
   only Gemini five-hour and weekly quota fractions and timestamps to
   `~/.usage-hub/antigravity-quota.json`. Non-interactive runs may never call
   the status line. Each window expires independently. A full window whose
   reset time moves with the clock has no fixed countdown.

For a standalone collector, merge
`"antigravity": {"mode": "on", "method": "passive"}` into the `sources` object
in `~/.usage-hub/desktop-connections.json`. Preserve any existing account
entries.

If you only installed the Mac app, use `node "<collector>/agy-statusline.mjs"`
as the command, replacing `<collector>` with the absolute path to the app's
`Contents/Resources/collector` directory. Escape the inner quotes in JSON.
Without Node.js on the Mac, write `~/.usage-hub/node/bin/node` in place of `node`.
For a custom location, run
`node "<collector>/agy-statusline.mjs" /absolute/path/reading.json`
as the status command and select the same file in **Local usage snapshot
(JSON)** or set `USAGE_HUB_ANTIGRAVITY_QUOTA_FILE` to it.

Existing files with `capturedAt` and a saved `agy usage` report still work.
You can also explicitly select a legacy Orca v1 readings file. Only its local
default Gemini entries with future resets are used, with their original
change times.

### Kimi Code

```bash
npx burnrings configure kimi
npm run configure:kimi            # the same, from a source checkout
```

The helper hides input and updates only `KIMI_CODE_API_KEY` in
`~/.usage-hub/env`. Without a key, the sign-in of Kimi Code itself is used. It is
sent only to the site it was made at, `kimi.com` or `kimi.ai`: with
`KIMI_CODE_BASE_URL` set to another host, a key is required. A sign-in Kimi Code
made with other addresses of its own is not looked for.

That sign-in often lasts 15 minutes. Kimi Code renews it while it is open, and
BurnRings never does. Once it has run out, the card keeps the last figures with
the time they were read, and says that opening Kimi Code once updates them. A
limit that has reset since is left out. A key goes on working by itself.

The request carries this program's own name, `AI-Usage-Dashboard`, and no
prompt. Kimi's [documentation](https://www.kimi.com/code/docs/en/) tells
third-party tools to use an API key. If you want to keep to that, enter one, and
the sign-in is not used.

The collector reads the limits Kimi supplies, which can include a five-hour,
weekly or monthly meter. A monthly limit may start on a subscription date.
[How the dashboard determines cycle length](architecture.md#account-resets-and-public-forecasts)
explains when a 30-day window is approximate.

### OpenCode local logs

BurnRings reads OpenCode token usage from `$XDG_DATA_HOME/opencode`, which
defaults to `~/.local/share/opencode`. It no longer scans Orca-managed
profiles automatically. To keep reading one of those profiles, start the
collector with `XDG_DATA_HOME` set to the **parent** of its `opencode`
directory. For example, if the logs are in `/path/to/profile/data/opencode`, run

```sh
XDG_DATA_HOME=/path/to/profile/data burnrings collector
```

This selects a single log directory. OpenCode Go subscription quotas are
[read separately](#documented-api-adapters).

Each reply in these logs names the provider that served it. With **OpenCode**
and **OpenCode Go** both on, replies the Go plan paid for are counted on the
OpenCode Go card, next to its limits, and towards that plan's monthly value.
The OpenCode card counts everything else, and is left out while there is
nothing else in the last seven days. All of it stays on the OpenCode card when
OpenCode Go is off or its queries are, when the key OpenCode saved is no longer
accepted, or when there is more than one key, since the logs do not say which key
was used. BurnBoard compares tools and always lists it under OpenCode.

### Documented API adapters

Each optional adapter is enabled automatically only after its required
configuration exists:

```bash
npx burnrings configure openai-api
npx burnrings configure openrouter
npx burnrings configure deepseek
npx burnrings configure opencode-go
npx burnrings configure github-copilot
```

From a source checkout, `npm run configure:provider -- openai-api` and the
others run the same flows.

The helper hides secret fields and updates `~/.usage-hub/env` with mode `0600`.
It never prints a saved key. Without a terminal it reads each answer as one line
of input, so a script can pipe a key in. An optional answer left blank keeps
what is saved, and `none` removes it.

- **OpenAI API** requires an Admin API Key with access to Organization Usage.
  It reports exact model tokens and requests over the past seven days. A normal
  project API key cannot access this endpoint.
- **OpenRouter** reports spend and limits for the configured key. Its window is
  daily, weekly, or monthly according to the key's `limit_reset`. A limit that
  never resets is measured against everything the key has spent.
- **DeepSeek API** reports the account balance. Its documented endpoint does
  not return a subscription quota window.
- **OpenCode Go** reports the subscription's 5-hour, weekly, and monthly limits.
  There are three ways, in this order:
  1. A key you enter from the OpenCode console, for example for another account.
     It is used with the documented usage endpoint.
  2. OpenCode 2's own report. The collector runs `opencode api --standalone GET
     /api/experimental/usage/limits`, and OpenCode asks with its own sign-in,
     which the collector does not use. The card appears by itself on a machine
     where OpenCode is used and signed in to an account with the plan. OpenCode
     is not run while its source is off or Passive.
  3. The Go key OpenCode saved on this machine, with the same endpoint as in 1.
     This is for an older OpenCode, for one that answers without a Go plan, and
     for an outage while OpenCode has not reported a plan since BurnRings was
     started. OpenCode is then asked first again after 15 minutes.

  Someone without the plan gets no card and is asked about again every 15 minutes
  at most. The plan's tokens come from the
  [OpenCode logs](#opencode-local-logs) on this machine.
- **GitHub Copilot** uses the user AI Credits billing endpoint. The fine-grained
  token needs only `Plan: read`. User-level billing covers a personally billed
  Copilot plan; organization-managed seats require an organization endpoint
  and are not included by this adapter. Set the optional monthly credit limit
  only if you want a percentage gauge.

OpenRouter and DeepSeek are prepaid balances, not subscriptions, so the
dashboard and the macOS app list them in a "Pay-as-you-go" strip under the plan
cards: the balance, what was spent over the last seven days, and
roughly how many days are left at that pace. The collector works the spend out
from the balance readings it keeps in `~/.usage-hub/usage.db`. A top-up is not
counted as spend, and no pace is shown until the readings span 24 hours.

To override auto-discovery, select adapters explicitly:

```text
USAGE_HUB_PROVIDERS=codex,kimi,openrouter,deepseek
```

The ids are `codex`, `claude`, `claude-fable`, `kimi`, `grok`, `antigravity`,
`opencode-go`, `github-copilot`, `openai-api`, `openrouter`, `deepseek`, `muse`,
`zai`, `minimax`, `volcengine`, `alibaba`, `relay`, `opencode-local`, `gemini-cli`,
`qwen-code`, `command-code` and `mcode` (MiniMax Code). `claude-fable` is the Fable weekly limit drawn on the Claude card; a
list that names `claude` includes it wherever the account's plan usage is read.
A name that is none of these is reported in the collector's log.

### Meta Muse

Muse has no usage API, so its card is kept by hand. Set `USAGE_HUB_MUSE_FILE` to
a JSON file that need not exist yet, then open <http://127.0.0.1:4317/muse> and
fill in the form. The card is marked as entered by you.

### Magpie (detection only)

BurnRings does not read [Magpie](https://github.com/yetone/magpie) usage yet.
`burnrings doctor` only reports that a Magpie usage log exists:

```text
[INFO] Magpie: detected at ~/.config/magpie: 1234 usage log lines (412 KB; counted only, not read yet; support planned)
```

The line is absent when there is no Magpie folder. The folder is
`$XDG_CONFIG_HOME/magpie` when that variable holds an absolute path, otherwise
`~/.config/magpie`. For a portable copy, set `USAGE_HUB_MAGPIE_DIR` to its
`data` folder in the environment `doctor` is run with.

The check runs only when you run `doctor`. The collector, the dashboard and the
Mac app do not look at Magpie. It checks that the folder exists, counts the
line endings in `usage.jsonl` and counts the file names in `usage-archive`. No
line is parsed, kept or printed, and a link in place of the log is not
followed. It opens no other file in that folder, such as `providers.json` or
the sign-in files. It does not call Magpie's port or run `magpie`. Nothing is
shown as a card and nothing is uploaded.

### macOS app

The app shows what the collector at `http://127.0.0.1:4317` reads. The packaged
app built below includes that collector and starts it; only a development run
with `npm run menubar` needs a separate `npm run collector`. The bundle is
still called "Menu Bar", but it opens as a window: the menu bar icons are a
setting.

```bash
npm run build:menubar
open "dist/AI Usage Dashboard Menu Bar.app"
```

It targets macOS 14 or newer and contains no provider SDKs or credentials. The
[macOS guide](../apps/macos-menu-bar/README.md) covers everything in the app;
there is a [Chinese version](../apps/macos-menu-bar/README.zh-CN.md) too.

### NextReset

The macOS app includes a local **NextReset** page. It shows the next
provider reset and recent early recoveries. Collection and a readable local
history database are needed to identify recoveries. A new installation may
have no entries.

**Sync & Privacy › Reset news and forecasts** appears in the two online modes. Enable it to add
platform announcements and forecasts. Turn it off to cancel the request
and clear the in-memory feed. This leaves local history intact. See the
[network description](security.md#network-boundaries) and the
[public data sources](../worker/resets/README.md#evidence-and-credits).

### Token-capacity calibration

Quota conversion has no built-in capacity. Set a calibration value to enable a
converted token estimate; when unset, the dashboard shows only the provider's
quota percentage. These values are your own display calibrations, not official
limits.

```text
USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY=
USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY=
```

The helper command atomically updates only the selected capacity assignment in
the private local env file, preserving comments and other credential lines, as
the other `configure` commands do:

```bash
npm run configure:capacity -- kimi 10000000
npm run configure:capacity -- kimi clear
```

## Optional Cloudflare deployment

The repository builds a vinext application for Cloudflare Workers and uses a D1
binding named `DB`.

1. Authenticate and create D1:

   ```bash
   npx wrangler login
   npx wrangler d1 create ai-usage-dashboard
   ```

2. Generate separate ingest and viewer secrets:

   ```bash
   npm run generate:cloud-secrets
   ```

   They are written to `~/.usage-hub/cloud-secrets.json`, mode `0600`. The
   command refuses to replace a pair that is there; see
   [replacing the secrets](#replacing-the-secrets).

3. Build, replacing the example UUID with the one `d1 create` printed:

   ```bash
   USAGE_HUB_D1_DATABASE_NAME=ai-usage-dashboard \
   USAGE_HUB_D1_DATABASE_ID=00000000-0000-0000-0000-000000000000 \
   npm run build
   ```

4. Create the tables:

   ```bash
   npx wrangler d1 migrations apply ai-usage-dashboard \
     --remote \
     --config dist/server/wrangler.json
   ```

   Run this again after every upgrade, before deploying. It applies only the
   migrations the database does not have yet.

5. Deploy:

   ```bash
   npx wrangler deploy \
     --config dist/server/wrangler.json \
     --secrets-file ~/.usage-hub/cloud-secrets.json
   ```

6. Point the local collector at the deployed dashboard:

   ```bash
   npm run configure:cloud -- https://dashboard.example
   ```

A running collector picks the endpoint up on its next cycle, within a minute.
`npm run copy:view-code` copies the generated viewer code for the hosted page.

### A database made before migrations were tracked

Earlier versions of this guide created the tables with
`wrangler d1 execute --file=drizzle/0000_blushing_ravenous.sql`. Such a database
has the tables but no record of that migration, so `migrations apply` would try
to create them again and fail. Record it once:

```bash
npx wrangler d1 migrations list ai-usage-dashboard --remote \
  --config dist/server/wrangler.json
npx wrangler d1 execute ai-usage-dashboard --remote \
  --config dist/server/wrangler.json \
  --command "INSERT INTO d1_migrations (name) VALUES ('0000_blushing_ravenous.sql')"
```

The first command creates the record table; the second marks the migration as
applied.

### A second machine

Every machine that pushes to the dashboard needs the same two secrets. Copy
`~/.usage-hub/cloud-secrets.json` to the same path on the other machine, keep
its mode at `0600`, and run `npm run configure:cloud` there with the same
address. Without that file the command reads the secrets from
`USAGE_HUB_PUSH_TOKEN` and `USAGE_HUB_VIEW_TOKEN` in its environment.

### Replacing the secrets

`npm run generate:cloud-secrets -- --force` writes a new pair. Until the
dashboard is deployed with it (step 5) the dashboard still expects the old
pair, and after that every collector is refused until `npm run configure:cloud`
has been run again on its machine. Do the three in one go.

## Custom and private collectors

Custom collectors are intentionally outside this repository. They can send a
normalized provider without revealing how that provider was accessed:

```bash
curl -X POST https://dashboard.example/api/ingest \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  --data @sanitized-snapshot.json
```

Use synthetic data while developing. Never place a real ingest token in a shell
history, fixture, issue, or repository.

The full provider object is documented in
[Provider development](provider-development.md). The server sanitizer is the
final authority: unknown fields are discarded, payloads are limited to 64 KiB,
and only credential-free normalized values are stored.

## Environment reference

| Variable | Process | Meaning |
| --- | --- | --- |
| `KIMI_CODE_API_KEY` | local collector | Optional long-lived Kimi key |
| `KIMI_CODE_BASE_URL` | local collector | Optional HTTPS base URL, without a user name, query or fragment. A host outside `kimi.com` and `kimi.ai` needs `KIMI_CODE_API_KEY` |
| `OPENAI_ADMIN_KEY` | local collector | Optional OpenAI Organization Usage Admin key |
| `OPENROUTER_API_KEY` | local collector | Optional OpenRouter key |
| `DEEPSEEK_API_KEY` | local collector | Optional DeepSeek key |
| `OPENCODE_GO_API_KEY` | local collector | Optional OpenCode Go key, used in place of OpenCode's own report and its saved key |
| `GITHUB_COPILOT_USERNAME` | local collector | User whose personally billed AI Credits are queried |
| `GITHUB_COPILOT_TOKEN` | local collector | Fine-grained token with `Plan: read` |
| `GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT` | local collector | Optional local comparison limit |
| `USAGE_HUB_PROVIDERS` | local collector | Optional explicit comma-separated adapter IDs, [listed above](#documented-api-adapters) |
| `USAGE_HUB_DISABLE_PROVIDERS` | local collector | Optional comma-separated adapter IDs to leave out; see below |
| `USAGE_HUB_AUTO_DISCOVERY` | local collector | Set to `0` to stop looking for `agy`, `grok`, `opencode` and its saved Go key, and to keep the Mac app from adding Claude Code's status line by itself; see [automatic discovery](#automatic-discovery) |
| `CODEX_HOME` | local collector | Optional Codex data directory |
| `USAGE_HUB_CODEX_DISCOVER_PROFILES` | local collector | Set to `off` to skip automatic discovery of additional Codex homes |
| `CLAUDE_CONFIG_DIR` | local collector | Optional Claude Code data directory; session logs are read from `$CLAUDE_CONFIG_DIR/projects` |
| `KIMI_CODE_HOME` | local collector | Optional Kimi data directory |
| `GROK_HOME` | local collector | Optional Grok data directory, which holds its sign-in |
| `USAGE_HUB_CODEX_LOG_ESTIMATE` | local collector | Set to `off` to disable Codex local log estimation |
| `USAGE_HUB_CLAUDE_LOG_ESTIMATE` | local collector | Set to `off` to disable Claude Code local log estimation |
| `USAGE_HUB_GROK_LOG_ESTIMATE` | local collector | Set to `off` to disable Grok Build [local token counts](#grok-build-token-counts) |
| `MINIMAX_DATA_DIR` | local collector | Optional MiniMax Code data directory, `~/.minimax` by default. Its local token counts have their own card, because MiniMax Code can also use models from other providers |
| `USAGE_HUB_MCODE_LOG_ESTIMATE` | local collector | Set to `off` to disable MiniMax Code local token counts |
| `USAGE_HUB_SCAN_IN_PROCESS` | local collector | Set to `1` to read the weekly Claude Code, Codex, Kimi and Antigravity logs inside the collector, as before, and not in a second process that exits after each round. Kept for one release |
| `USAGE_HUB_CLAUDE_BIN` | local collector | Absolute path to the `claude` executable; Claude Code then fetches the plan usage itself |
| `USAGE_HUB_CLAUDE_SIGNIN_DIR` | local collector | Optional Claude Code config folder holding a sign-in used only for usage |
| `USAGE_HUB_CLAUDE_OAUTH_USAGE` | local collector | Older route: set to `1` to read the stored token and call the usage endpoint; used only without `USAGE_HUB_CLAUDE_BIN` |
| `USAGE_HUB_CODEX_BIN` | local collector | Optional `codex` executable; rate limits are then read through `codex app-server` and the stored sign-in becomes the fallback |
| `USAGE_HUB_GROK_BIN` | local collector | `grok` executable, where it is not [found automatically](#automatic-discovery) |
| `USAGE_HUB_AGY_BIN` | local collector | `agy` executable, where it is not [found automatically](#automatic-discovery) |
| `USAGE_HUB_ANTIGRAVITY_PLAN` | local collector | Plan name to show on the Antigravity card, such as `Google AI Pro`; `agy usage` does not report it |
| `USAGE_HUB_BRAND_NAME` | local collector | Name this installation shows in the macOS app (window title, the link that opens the dashboard); default `BurnRings` |
| `USAGE_HUB_BRAND_MARK` | local collector | Short mark, up to 16 characters, shown in place of the name at the top of the macOS panels |
| `USAGE_HUB_CLAUDE_QUOTA_FILE` | local collector | Optional status-line snapshot path, shared by the collector and `collector/claude-statusline.mjs` |
| `USAGE_HUB_KIMI_QUOTA_FILE` | local collector | Optional saved Kimi reading, for the passive and hybrid methods |
| `USAGE_HUB_ANTIGRAVITY_QUOTA_FILE` | local collector | Optional [Antigravity quota file](#passive-antigravity) for Passive and Hybrid. The default account uses `~/.usage-hub/antigravity-quota.json` if unset. |
| `USAGE_HUB_MUSE_FILE` | local collector | JSON file behind the hand-kept Muse card; enables it |
| `USAGE_HUB_MAGPIE_DIR` | `burnrings doctor` | Optional Magpie data folder for the [detection line](#magpie-detection-only); read from the process environment only |
| `USAGE_HUB_HISTORY_DAYS` | process environment | Optional retention cap of at least 31 days |
| `USAGE_HUB_LEAGUE_RETAIN` | local collector | Set to `1` before launch for automatic background log checkpoints. Default off. Set to `0` to suppress the daily rows in cloud sync as well. |
| `USAGE_HUB_FLEET_SECRET` | local collector | Optional [headless agent](headless-agent.md) secret for the loopback hub |
| `USAGE_HUB_PUSH_URL` | local collector | Hosted `/api/ingest` endpoint |
| `USAGE_HUB_PUSH_TOKEN` | local collector | Hosted ingest bearer secret |
| `USAGE_HUB_CLOUD_URL` | local collector | Optional hosted root URL for merging additional sanitized providers |
| `USAGE_HUB_VIEW_CODE_FILE` | local collector | Optional viewer-code path |
| `USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY` | local collector | Optional Codex quota-conversion calibration; unset disables the converted estimate |
| `USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY` | local collector | Optional Kimi quota-conversion calibration; unset disables the converted estimate |
| `USAGE_HUB_HOST` | local collector | Optional bind address (default `127.0.0.1`). It does not open the collector to other computers: a request must still name `127.0.0.1`, `localhost` or `[::1]` as its host |
| `USAGE_HUB_PORT` | local collector | Optional bind port (default `4317`). For a collector run on its own: the web dashboard and the macOS app always look on `4317` |
| `PORT` | web dashboard | Port of the local web page (default `3000`) |
| `HOST` | web dashboard | Bind address of the local web page under `burnrings` (default: both loopback addresses, so `localhost` cannot lead to another program). The page shows usage only when a browser on the same computer opens it as `localhost` or `127.0.0.1`; under any other name it is the hosted copy and asks for a view code. For another device, use the [hosted dashboard](#optional-cloudflare-deployment) |
| `USAGE_HUB_POLL_INTERVAL_MS` | local collector | Optional local scheduler tick in ms (default `60000`, minimum `30000`). It does not change how often a provider is asked: once every five minutes at most, with one quick retry after a failure |
| `USAGE_HUB_DB` | local collector | Optional local history database path |
| `USAGE_HUB_ENV_FILE` | local collector, `configure` commands | Optional private env file path |
| `INGEST_TOKEN` | hosted Worker | Secret accepted by `/api/ingest` |
| `VIEW_TOKEN` | hosted Worker | Code used to create a viewer session |
| `USAGE_HUB_D1_DATABASE_ID` | build | D1 database UUID |
| `USAGE_HUB_D1_DATABASE_NAME` | build | D1 database name |
| `USAGE_HUB_R2_BUCKET_NAME` | build | R2 bucket name, used only when `.openai/hosting.json` asks for a bucket; see below |
| `USAGE_HUB_PUSH_TOKEN`, `USAGE_HUB_VIEW_TOKEN` | `npm run configure:cloud` | The two secrets, for a machine without `~/.usage-hub/cloud-secrets.json` |
| `USAGE_HUB_ALLOW_INCOMPLETE_PACK` | `npm pack` | Set to `1` to pack without the prebuilt macOS app, for an experiment. Never for a release |
| `USAGE_HUB_NODE` | macOS app | Node.js executable that runs the bundled collector; found automatically when unset |
| `USAGE_HUB_UPDATE_REPO` | macOS build | `owner/name` of the GitHub repository whose releases the app follows |
| `USAGE_HUB_DASHBOARD_URL` | macOS build | Web dashboard the app links to |
| `USAGE_HUB_SIGN_IDENTITY` | macOS build | Code-signing identity; ad-hoc when unset |
| `USAGE_HUB_DEMO_UPDATE` | macOS `--demo` | Synthetic version string offered as an available update in offline demo mode |

Most **local collector** variables can be set in `~/.usage-hub/env`, which is
read again on every cycle. A few belong in the environment the collector is
started with, because they are needed before that file is read or because they
move a tool's own data: `USAGE_HUB_ENV_FILE`, `USAGE_HUB_HOST`,
`USAGE_HUB_PORT`, `USAGE_HUB_POLL_INTERVAL_MS`, `CODEX_HOME`,
`CLAUDE_CONFIG_DIR`, `GROK_HOME` and `MINIMAX_DATA_DIR`. Lines the collector does not know are
ignored. `USAGE_HUB_DB` is read from the file too, but only at startup. A path in
the file may start with `~/`.

`.env.example` in the repository lists the same settings, grouped by where
each is read.

`.openai/hosting.json` is an optional, untracked file for a hosting service
that supplies the bindings itself. `{"d1": "DB", "r2": null}` is what the build
assumes without it: `d1` names the database binding, which the code expects to
be `DB`, and `r2` names a bucket binding or is `null` for none. Nothing in this
project stores anything in a bucket.

## Disabling specific providers

`USAGE_HUB_DISABLE_PROVIDERS` pins providers off without listing everything
else. It wins over both auto-detection and an explicit `USAGE_HUB_PROVIDERS`
list. Typical use: a laptop whose Claude Code usage is already reported by
another machine through cloud sync should not double-count its local logs:

```bash
USAGE_HUB_DISABLE_PROVIDERS=claude npm run local
```

The value is a comma-separated list of provider ids and can live in
`~/.usage-hub/env`.

With cloud sync, a source left out this way is still shown when the hosted
dashboard holds a copy of it, this machine's own last upload included. To
remove the card as well, turn the source off in the app or delete its row from
the hosted database.

### Several accounts of one source

**Automatic Codex discovery.** With the default `~/.codex` home and local
estimates enabled, BurnRings also checks these common layouts for independent
homes on the same device.

- `~/.codex-*` and `~/.codex_*`
- One level under `~/.codex/profiles/`, `~/.codex/accounts/` and `~/.codex-homes/`

A candidate needs a regular `auth.json` or `config.toml` and a local
`sessions/` or `archived_sessions/` directory. The detector checks file
metadata only. It skips symlinks and common backup names, checks up to
32 candidates and adds up to eight extra homes. It does not edit settings.
The overview shows a numbered card when a discovered home has usable log
data. The primary and explicitly configured homes take priority for copied
rollouts. These extra cards use passive log readings even with queries enabled.

Switching logins within one home leaves shared logs. A named
[Codex configuration profile](https://developers.openai.com/codex/config-advanced)
alone does not provide a separate usage history. Use independent homes for
separate totals. A nondefault primary `CODEX_HOME` or
`USAGE_HUB_CODEX_DISCOVER_PROFILES=off` disables the search. Manually
configured accounts still work.

**In the Mac app.** For Claude Code, Codex and Grok choose **Sources → Add
source → Another account**. The app writes the entry described below, with a new
folder under `~/.usage-hub/accounts/` or one that you choose, and shows the
command that signs in to it. When a chosen Claude Code folder links its
`projects` to the default account's, only its limits are read, so the same
sessions do not show on two cards.

**Manual setup.** To use a different folder layout or set up another
provider, quit the app and add the accounts to
`~/.usage-hub/desktop-connections.json`:

```json
{
  "version": 1,
  "sources": {
    "grok": {
      "mode": "on",
      "accounts": [
        { "key": "k3f9", "alias": "Work", "values": { "GROK_HOME": "/Users/me/.grok-work" } }
      ]
    }
  }
}
```

The file can hold a key, so a file made by hand should be readable by its
owner only:

```bash
chmod 600 ~/.usage-hub/desktop-connections.json
```

Sign in to the extra account first, with the same folder:

```bash
GROK_HOME=/Users/me/.grok-work grok login
```

- The source's own settings stay its default account.
- `key` is one to four lowercase letters or digits. Choose it once and keep it:
  the account's history is stored under it.
- `alias` is optional. Without one, accounts are told apart by number
  (`Grok Build #1`, `Grok Build #2`). An `alias` next to `accounts` names the
  default account.
- `values` takes the source's own folder, file or key fields, listed in
  `collector/desktop-sources.json`: `USAGE_HUB_CLAUDE_SIGNIN_DIR` for Claude
  Code, `CODEX_HOME` for Codex, `GROK_HOME` for Grok Build. An account with
  none of these is ignored, since it would only repeat the default one. An
  account that has only a file of saved readings shows that file and is never
  queried.
- `method` sets the account's quota method. It follows the source's otherwise.
- For the self-hosted dashboard an extra account must opt in using
  `"publish": true`. Managed Cloud Sync shares only eligible primary quota
  observations. The hosted publication switch cannot enable it.

The Fable limit follows Claude Code: each Claude account gets its own, and none
is read while Claude Code is off or read passively.

### Separate local and remote accounts on macOS

For Antigravity, Codex, Grok or Kimi, open the source editor and enable
**Separate local and remote accounts** only if the existing remote snapshot
represents a different account. Enter two distinct, short display aliases.
This adds no login or quota request. Local collection still follows the
selected method. The remote card requires an existing cloud snapshot.
Both split cards are excluded from outgoing sync, so this Mac cannot replace
the remote quota with its local one. Other sources keep their sync settings.

Each source has one local and one remote slot. History follows the slot,
even after renaming it. Old unsplit history is retained separately. Switching
login within a slot does not create a new identity, and accounts are not
detected automatically. For two sign-ins on this Mac, see
[several accounts of one source](#several-accounts-of-one-source).
