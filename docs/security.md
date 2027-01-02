# Security model and limitations

## Security goals

Provider credentials should never enter:

- Git or build artifacts;
- the browser;
- SQLite or D1;
- sanitized snapshots;
- application logs.

These goals depend on keeping real values outside source-controlled files.

## Automatic discovery

On its own, the collector uses what the tools on this computer left in
[a fixed list of places](configuration.md#automatic-discovery). It does not
search the disk. These rules hold for everything it finds:

- **Read only.** No file of a tool is written, and no sign-in is renewed. The
  refresh endpoints are never called.
- **One destination.** A token or key is sent over HTTPS to the vendor it
  belongs to, to ask for the quota. It is not logged, stored, synced, shown on
  a page, handed to another program or sent to the makers of BurnRings.
- **Only the vendor's own program.** `agy` and `grok` are started only from a
  place their vendor's installer uses, only once `agy` has been used and `grok`
  signed in here, and only for their quota. Both are told not to update
  themselves meanwhile. A program of the same name elsewhere is ignored. `agy`
  keeps its sign-in in the Keychain, where BurnRings does not look: if nobody is
  signed in, it says so itself and is asked less and less often.
- **Claude is not asked.** Its figures come from a file Claude Code wrote for
  itself. Asking could renew the sign-in you share with Claude Code, and its
  terms restrict automated access, so that is left to you.
- **Off means off.** A source switched off, **Passive**, **Local Only** and a
  disabled query switch all stop it, and an update never turns them back on.
  Neither do lost preferences: the [policy file](configuration.md#choose-network-access)
  keeps a chosen restriction as well.

One thing is written into a tool's own settings: a status line for Claude Code,
which [Undo](configuration.md#claude-keep-current) takes out again. The Mac app
adds it by itself only where there is none, after a note on the screen has said
so, and never a second time. It extends a status line of your own only after a
press, and the collector alone writes nothing. Of what Claude Code hands over,
only the limits and the time are kept.

`tests/zero-setup.test.mjs` starts a real collector on a computer with
fabricated sign-ins and checks each of these rules, also that `claude` is never
started and nothing is sent to Anthropic.

## Credential handling

- Codex: with `USAGE_HUB_CODEX_BIN` set, Codex reports its own rate limits.
  Otherwise, or when it doesn't answer, credentials are read from the existing
  CLI file and never modified.
  The collector decodes the access token's JWT `exp` claim locally to report
  when the cached token expired. It leaves session renewal to the CLI and never calls the OAuth refresh
  endpoint. This is deliberate: the codex CLI's refresh tokens are single-use
  (rotating — the auth service rejects a replayed refresh token with
  `refresh_token_reused` and forces a fresh sign-in), and the CLI may keep
  its canonical tokens in the OS keyring rather than `auth.json`. Refreshing
  outside the CLI could therefore invalidate the user's real Codex session.
- Claude Code: by default no credential is read and Claude is not contacted. The
  plan figures are the ones Claude Code [saved for itself](configuration.md#claude-saved-usage)
  in `~/.claude.json`. That file also holds your account's details and project
  paths. The collector uses the usage entry, the id of the account it belongs
  to and the plan's name, and keeps and sends nothing else from it.
  With `USAGE_HUB_CLAUDE_BIN` set, Claude Code fetches its own
  plan usage and the collector reads no credential. It is started in stream
  mode with one `get_usage` control request and no prompt, in safe mode with
  built-in tools disabled, strict MCP configuration, and session saving
  disabled. Managed settings and policy-configured hooks still apply. Without
  the executable, `USAGE_HUB_CLAUDE_OAUTH_USAGE=1` opts into reading the access
  token from the CLI's own store (macOS Keychain, or `.credentials.json`); it
  is never modified and is sent only to Claude's usage endpoint. For the same
  reason as Codex, the collector never calls the OAuth refresh endpoint.
- Where a vendor's own CLI can report usage, the collector asks that CLI
  instead of handling a token: Claude Code (`get_usage`), Codex
  (`codex app-server`, rate-limit read), Grok Build (its billing request over
  ACP, or `grok usage --json` in versions without it), Antigravity
  (`agy usage`) and OpenCode Go (`opencode api`, usage limits read).
  Each CLI owns its sign-in and renews it. The CLI is started with only
  `HOME`, `PATH`, the user name, `TMPDIR`, locale and proxy variables, plus
  the folder that holds its sign-in when one is set, so keys from the private
  env file never reach it.
- Kimi Code: the CLI's access token is read from its credentials file, unless
  you entered a key. It is sent only to the site it was made at, `kimi.com` or
  `kimi.ai`, never modified, and left alone once it has expired. The request
  carries this program's own name, `AI-Usage-Dashboard`, not that of Kimi's
  program, and no device id. The limits of the last answer are kept in
  `~/.usage-hub/kimi-last-reading.json`, mode `0600`, for the time after the
  sign-in has run out. Of the account, or of the token where that does not name
  one, the file holds only a one-way digest, so that another account is not
  shown them.
- OpenCode Go: unless you entered a key, OpenCode 2 is asked for the limits. It
  uses its own account sign-in, which the collector does not take from there. The
  Go key it saved in its database, or its older `auth.json`, is looked up too. It
  is sent only if OpenCode can't report a Go plan, and only to `opencode.ai`. For this
  question OpenCode gets an empty settings folder and no update check, so that it
  installs no plugin, starts no MCP server and does not replace itself. Settings
  that an administrator or your OpenCode organization enforces still apply.
- The readers that took a token from the Cursor desktop app were removed.
  Cursor stores that token encrypted, and the collector does not undo
  another product's protection.
- Optional provider keys (Kimi, OpenAI Admin, OpenRouter, DeepSeek, OpenCode
  Go, GitHub Copilot) are entered through a non-echoing prompt and stored in
  `~/.usage-hub/env` with mode `0600`, written via an atomic rename.
- Keys entered in the macOS app go to `~/.usage-hub/desktop-connections.json`,
  also with mode `0600`. **They are in plain text there**, as they are in the
  env file: the file mode keeps other users out, not other programs running as
  you. The app never shows a saved key again.
- The app itself handles no provider sign-in. It shows the vendor's own login
  command, and the sign-in happens in the vendor's tool.
- Hosted ingest and viewer credentials are separate.
- `.env*`, `.openai/hosting.json`, private overlays, local databases, logs, and
  generated secret files are ignored by Git.

## Local log estimator

The Codex log estimator reads only lines containing `token_count`,
`turn_context`, or `session_meta`. It extracts numeric cumulative token
counters, a bounded model label, and only the rollout IDs/relationship fields
needed to recognize inherited counters. It does not include raw events in API
responses, SQLite, D1, or logs. Counting follows counter deltas per rollout.
When a fork or resumed rollout replays an ancestor's cumulative states with new
timestamps, the matching ancestor prefix is removed before novel child turns
are counted. The estimator emits both a local-day range and a subscription-cycle
range; the latter aligns with the weekly window embedded in events and falls
back to the trailing seven days. `totalTokens` equals input plus output when
those source counters exist. Cached input and reasoning output are exposed as
subsets and are not added again.

The [local parse caches](configuration.md#local-log-caches) are disposable.
They store counters, timestamps, model labels, parser state, file metadata
and one-way fingerprints for deduplication. The weekly Codex cache also
stores plan labels, quota windows and credits. Its separate cost report
uses public model names and omits quota windows. Profile and session names
are hashed. Fingerprints can link records from the same session. Raw prompts, responses, unfinished
lines and sign-in material are excluded. The collector uses private
directories and atomically replaces owner-only files. Compression and
checksums detect damaged entries. They do not encrypt this data. A program
running as the same user can read it. The cache files are never uploaded.

This is a data-minimization property, not a filesystem sandbox: the local
process still has the permissions of the user who starts it. Disable the scan
with `USAGE_HUB_CODEX_LOG_ESTIMATE=off` when that access is undesirable.

## Network boundaries

On a new Mac the app starts in **Local + Live Feeds**: from the first launch,
before any question is put, it asks the vendors of the tools it finds for your
quota, which a note on Overview says. It also asks GitHub whether a newer version
is out, which **General** can turn off. A Mac without Node.js 22.13 or newer
gets one from `nodejs.org`: the only program the app downloads besides its own
updates. The archive has to match the SHA-256 written in the app before anything in it is
unpacked or started, and a redirect to another host is refused. It is asked for
once, and again after a failure or when an update of the app names a newer one;
the request carries no account, device name or usage. In **Local Only** this
waits for a click. Nothing is uploaded before you sign in, and
the public reset feed and BurnBoard's downloads wait until you turn them on.
**Sync & Privacy** controls
public feeds, provider queries and the cloud service. Online modes allow
queries by default. **Local Only** and per-source **Passive** block active
quota queries. BurnRings checks recent local readings before falling back
to the tools it found or you configured in the default mode. It serializes its own Claude,
Codex and Grok requests per profile and sends EOF before escalating to
signals for a tool that will not exit. A vendor CLI can renew its own
credentials. BurnRings cannot coordinate writes made by unrelated processes
or prevent a service from expiring a session. Leaving cloud
mode stops uploads, quota sharing and automatic publication. Returning while
still signed in resumes the first two if they were on, never publication.
A server may already have received a request before consent changed. To
remove previous uploads, use the account controls while connected. For
[quota sharing](cloud-sync.md), review device labels, hourly readings and
daily Overview counters. A new cloud login starts background sync of
tokens, quota readings and prepaid balances, even if BurnBoard history is off.
The preview linked in the sign-in shows that first upload beforehand. The sync
path reuses the primary local session counters. Local-only mode blocks uploads. Use an anonymous label. The operator can see the
submitted counters and connection metadata. A standalone CLI without a Mac
policy asks the same vendors. See [configuration](configuration.md).


- The local collector listens on loopback unless `USAGE_HUB_HOST` says otherwise,
  and always rejects requests whose `Host` header is not `127.0.0.1`,
  `localhost`, or `[::1]` on its port.
- The local API asks for no password. Every program on the computer, another
  user's included, can read what the dashboard shows from it: usage, token
  totals by model, the computer's name and, in `/api/sources`, local paths.
  Such a program can also change a few things, by sending what the pages send:
  save a Muse reading, turn BurnBoard's downloads on or off, start a BurnBoard
  scan and erase the kept BurnBoard history. Without `USAGE_HUB_FLEET_SECRET`, or
  while the Mac app is not in **Cloud Sync** mode, it can also hand in figures as
  if from another machine. File modes protect the keys and the history database,
  not this port; on a computer shared with people who should not see the figures,
  do not run the collector.
- Changing the sync, its account, the plan costs or BurnRings' line in Claude
  Code's settings needs a key. The collector makes it once and keeps it in
  `~/.usage-hub/local-key`, a file that only you can open, in a folder that only
  you can enter. This keeps out other users of the computer and apps in a
  sandbox. It does not keep out a program that runs as you, because that can read
  the file too. The Mac app never sends the key, only a code made with it that is
  good for this one request and for a minute. So a program that is on the port
  before BurnRings does not get the key. But the app takes it for its collector:
  it can show wrong figures, and it sees what you type to sign in to sync.
- Provider overrides and cloud URLs must be credential-free HTTPS URLs.
- Requests that name another web origin are refused where it matters:
  `/api/refresh` and `/api/widget` accept only the local dashboard, a reading is
  saved on `/muse` only from that page's own form, and `/api/sources`, which
  names local paths, accepts no web page at all.
- The desktop widget runs in the App Sandbox. It reads only `/api/widget`, which
  carries plan names and tiers, percentages, reset times, pay-as-you-go
  balances, and the display language. The names are those on the cards: the
  source, the alias you gave an account and, for a plan read on another device,
  that device's label. A headless agent goes by its hostname unless you
  [set a name](headless-agent.md). No path is included.
- In online modes the macOS app asks `api.github.com` for the project's latest release once a
  day, unless updates are set to **Only on request**. When GitHub refuses that
  request because too many came from the same address, the app reads the
  release pages on `github.com` instead. Either request carries the app's
  version and nothing else about the Mac or its accounts.
- While provider queries are allowed, the collector looks up the newest version
  of the command lines it finds installed, once a day each. It asks where that
  installation gets its updates: `downloads.claude.ai`, `registry.npmjs.org`,
  `opencode.ai`, Antigravity's own release server, `formulae.brew.sh` or, for
  OpenCode's Homebrew list, `raw.githubusercontent.com`. A request names the
  package and carries BurnRings' version, and nothing about your accounts;
  Antigravity's address also names the system and the type of processor, as its
  releases are listed by those. Grok Build is asked through
  `grok update --check`, which sends a request of its own. Nothing is installed:
  the app shows the command.
- The Mac reset calendar reads `/api/resets` from the local collector. This
  route rejects requests carrying an `Origin` header and does not fetch public
  news. Other local programs can read this API under the same conditions as
  the other loopback routes.
- **Reset news and forecasts** is off by default. While enabled and collecting,
  the Mac requests `https://resets.burnrings.com/v1/resets.json` roughly
  every five minutes. A failure can trigger a retry after one minute. The
  request uses a single public URL for all users. The service sees network
  metadata such as the IP address. The app sends no provider selection,
  account ID, usage, credentials or local history. It disables cookies and
  redirects and matches notices locally. Turning the switch off or pausing
  collection cancels the request and clears the in-memory public feed.
  Following an external source link opens that site separately.
- BurnBoard is off until it is turned on. Its **Leaderboards** ask
  whether to download public standings from `tokscale.ai` once a day, the
  Global board asks the same for `viberank.app` and `clawdboard.ai`, and
  nothing is fetched before a yes. After that the collector goes on until the
  downloads are paused under **Download settings**. Hiding BurnBoard on
  Mac leaves that preference unchanged. Each site sees the IP address.
  Selecting **This week** on the Tokscale board requests the current UTC
  week by date, automatically fetching all pages. Trial ranking uses the
  completed list locally. Selecting a public handle requests that profile
  and its device list by handle. Neither request sends your local usage
  or credentials. A handle marked with **This is me** stays in
  `~/.usage-hub/league-tokscale.json` on this computer. Manual submissions and
  account sync with automatic publication send scores to `api.burnrings.com`.
- Creating or joining a private circle also enables automatic ranking with
  that service. Existing memberships require a separate choice. The service
  sees your IP, alias and a random key per circle. Automatic updates send only
  the current UTC day and month with exact token totals including
  eligible synced sessions after deduplication. No minimum
  usage is required. Older clients round down to thousands. The service receives
  no raw logs, model splits or daily history through these updates. Two
  scores can reveal both members’ totals, and changes can reveal work hours.
  At three scores, a listed circle also shows its public total, with each
  contribution rounded down to thousands.
  With Cloud Sync enabled, the running Mac app can update in the background.
  Pausing keeps existing scores. Use the same client to withdraw them before
  clearing its storage. See [circle visibility](league.md#circles-and-open-league).
- An update is downloaded from that GitHub release. Its checksum comes from
  the same place, so it shows that the download is whole, not who made it. A
  copy signed with a Developer ID also refuses an update that its own team did
  not sign.
- The hosted ingest endpoint requires a bearer token and limits requests to
  64 KiB.
- Hosted usage responses require a viewer session and disable caching.
- Hosted dashboard history keeps 31 days. Local SQLite keeps 31 days of
  detailed samples and compacts older history by default. Optional BurnBoard
  files persist until removed separately. With daily retention enabled,
  the last finished local report has an owner-only display copy without
  session fingerprints. Older Codex counts use a separate per-profile cache.
  Neither is a sync source. See [local history](league.md#local-history)
  for deletion and fallback behavior.

The viewer code is suitable for a personal dashboard, not a multi-tenant
service. There is no account system, RBAC, audit log, or built-in brute-force
rate limiter. Put a public deployment behind Cloudflare Access or another
identity layer when stronger controls are needed.

## Snapshot minimization

`sanitizeRemoteSnapshot()` constructs new objects from accepted fields. It
does not pass unknown properties through. It bounds:

- provider, window, and model identifiers;
- string lengths;
- token counts and percentages;
- provider/window/model counts;
- timestamps and request size.

The accepted schema has no field for hostnames, paths, raw events, prompts,
completions, message IDs, access tokens, refresh tokens, or API keys.

A provider's own words, such as an error message, are free text, so they are
cleaned before they leave this machine: `collector/outbound-snapshot.mjs`
replaces local paths with `[path]` and email addresses with `[account]`.

### Additional Codex homes

[Automatic discovery](configuration.md#several-accounts-of-one-source)
checks a bounded set of local directory entries. For discovered profiles,
the collector reads log counters without opening sign-in files, running a CLI
or querying the provider. These profiles have no automatic quota publishing
or managed history sync. Their totals can appear in local exports and a
BurnBoard report you choose to share. Disable discovery with
`USAGE_HUB_CODEX_DISCOVER_PROFILES=off` to restrict reads to configured homes.

## Provider endpoint risk

Three adapters can call endpoints observed in official clients:

- Codex, without `USAGE_HUB_CODEX_BIN`:
  `https://chatgpt.com/backend-api/wham/usage`
- Kimi Code: `https://api.kimi.com/coding/v1/usages`, or the same path at
  `api.kimi.ai` for a sign-in made there
- Claude Code, only with `USAGE_HUB_CLAUDE_OAUTH_USAGE=1` and no executable:
  `https://api.anthropic.com/api/oauth/usage`

They are not documented as stable third-party APIs, and neither are the CLI
requests behind Claude Code (`get_usage`, marked experimental) and Grok Build,
or the entry in which Claude Code saves its usage.
Authentication, response shapes, rate limits, or availability can change
without notice. A provider error is a compatibility signal, not proof that an
account has no quota.

To keep a source from being contacted at all, set it to **Off**, or, for the five
sources that support it, to the **Passive** method. A source with several
accounts follows the same setting unless an account sets its own.

Use of provider accounts remains subject to the provider's current terms and
regional availability. This project does not bypass regional restrictions.

## Estimate limitations

Quota conversion appears only after the user configures a calibration capacity;
there is no default, and the value is not an official limit. Session-log totals
are exact for the numeric events that remain on this machine, but they are not
an account-wide bill: other devices, deleted sessions, missing ancestors, or
events the CLI never wrote can make them incomplete. The ancestry matcher
handles known fork/resume replay patterns but intentionally does not guess
across unrelated rollouts. Neither method is an invoice, subscription
entitlement, compliance record, or safe spending control.

## Reporting a vulnerability

Follow [SECURITY.md](../SECURITY.md). Do not publish credentials, private usage
data, raw logs, or a live vulnerable deployment in an issue.
