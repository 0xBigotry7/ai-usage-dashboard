# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions 0.8.0 and later are published as
[GitHub releases](https://github.com/0xBigotry7/burnrings/releases);
the version links below resolve once their tags are pushed.

## [Unreleased]

## [1.6.0] - 2027-01-02

### Upgrading

- Did you add a second Claude Code account in the Mac app with 1.5.0 or 1.5.1?
  That also set the `claude` program, and BurnRings has started Claude Code ever
  since to ask for the limits of every Claude account on that Mac. An update
  keeps the setting, because it can't be told from a choice of your own. To end
  it, open **Settings › Sources**, press **Edit…** beside Claude Code, empty
  **Claude Code executable (fetches plan usage)** and press **Save and check**.
- Do you also start BurnRings with `npx burnrings@latest`? Then
  [update the Mac app](apps/macos-menu-bar/README.md#updates) too. An app up to
  1.5.1 shows the figures of a newer collector, but cannot change the sync or
  the plan costs through it. A script of your own that changes them has to
  [sign its requests](docs/cloud-sync.md#local-collector-loopback-api-apicloud-sync).

### Added

- The Claude ring stays current by itself. If Claude Code has no status line,
  the Mac app adds one to its settings, and Claude Code then hands over its
  remaining limits while you use it in a terminal. A note on **Overview** says so
  first and has **Undo**; once undone, it is never added by itself again. A
  status line of your own stays: **Keep it current**, on the card and under
  **Sources**, can extend it. Without the app: `burnrings claude-statusline on`.
  No sign-in is read and Claude is not asked. See
  [what it does](docs/configuration.md#claude-keep-current).
- A Mac without Node.js gets its rings too. The app fetches the official Node.js
  24 from nodejs.org by itself (28 MB), checks it and keeps it in
  `~/.usage-hub/node`; Overview shows how far it is. In **Local Only** or
  without a network a button asks first. A Node.js of your own is always used
  instead. See [Node.js](apps/macos-menu-bar/README.md#nodejs).
- Any plan's account can be renamed from its page, or by right-clicking it in
  the window's sidebar or on its card. So can the computer a synced card comes
  from. Names stay on this Mac.
- Synced cards have the mark of the computer they come from. Choose a cloud, a
  kind of computer or the logo of its system on the card's page.
- The window's sidebar groups the accounts of one source, and the cards synced
  from one computer. A click on a group closes it or opens it again.
  Pay-as-you-go sources are a group too, each with its balance, and can be
  renamed there.
- **Show in** chooses where an account's card appears: the overview, the notch
  panel, desktop widgets and the menu bar. It is on the account's page, and in
  the menu of a right-click on the account or on its group in the sidebar. A
  hidden account is read as before and still notifies, and the sidebar always
  lists it.

### Changed

- BurnRings has its own domain: `api.burnrings.com` for sign-in, sync and
  BurnBoard, `burnboard.burnrings.com` for invitations, `resets.burnrings.com`
  for the reset news. Who is signed in stays signed in, with the same entries
  and circles. Older versions, open invitations and a server of your own keep
  working. Where a firewall lists allowed hosts, add these.
- Sync service: the privacy page and invitations to circles are now at
  `burnboard.burnrings.com`. Earlier links lead there and keep their code.
- Sync service: sign-in codes by email come from `login@burnrings.com` and read
  well in dark mode too. The code is in the mail, no longer in its subject.
- **My usage** in BurnBoard goes by your own calendar. West of Greenwich an
  evening's usage was shown under tomorrow's date. Leaderboards and circles keep
  UTC days.
- BurnBoard draws each model and tool in its maker's color, several of one maker
  in shades of it, and the rest in grey.
- In the window a stack of accounts opens sideways like a hand of cards, always
  to the side of the cards' marks, over the sidebar if need be. The card under
  the pointer stands out, and a click brings it to the front. In the
  notch panel and the menu bar panel it opens downwards within its own place.
- OpenCode Go: OpenCode's own report now comes before the Go key it saved. That
  key is sent only where OpenCode can't report a plan. A key that was
  entered still comes first. `USAGE_HUB_AUTO_DISCOVERY=0` and **OpenCode**
  switched off keep its program from being started for this card too.
- The app finds a Node.js from MacPorts, Volta, nodenv and Homebrew's `node@24`
  too, and so does `install.sh`.
- The outbound inspector and the OpenCode Go card no longer name an `npx`
  command on a Mac that has no `npx`.
- Sync service: its pages tell Cloudflare not to add a statistics script. The
  pages had blocked it, so it never ran.
- For people who run their own Worker: `SIGN_IN_ORIGIN` gives sign-ins at several
  addresses one return address, `PAGES_ORIGIN` does the same for the pages, and
  codes can be sent with Cloudflare Email Service. Without them nothing changes.
- The Mac app installs with a shorter line,
  `curl -fsSL https://burnrings.com/install.sh | sh`. The website serves a copy
  of `install.sh` from the latest release. The long address keeps working.

### Fixed

- Adding a second Claude Code account in the Mac app no longer has Claude asked
  for its limits. The figures Claude Code leaves in the account's folder are
  read. An account added with 1.5.0 or 1.5.1 is still asked until you empty
  **Claude Code executable** under **Sources**.
- OpenCode installs, updates and starts nothing while it is asked for its limits.
  Its plugins and MCP servers from the settings were loaded for each question.
- The built-in price list knows the current Claude models. BurnBoard and the
  reports use no other list, so usage of those models had no API value there.
  Claude Haiku 5.5 was listed at twelve times its price, and long prompts of
  Claude Opus 4.6 and Sonnet 4.6 at a surcharge that does not exist.
- The built-in prices of the other vendors are corrected from the vendors' own
  pages of 1 January 2027, and their current models are in the list. Gemini 4
  Hydrogen had a tenth of its price, Kimi K3 about a quarter and GPT-6.3 Astra
  about a third. The copy of the list behind the Mac app's badges is corrected as
  well, also for the Claude models.
- BurnBoard, the month value and the plan payback give every model of the price
  list its value, also GPT-6 Luna, Gemini 4 Carbon, DeepSeek V4.1 Flash and Kimi
  for Coding, and names with a provider, `[1m]` or an effort around them. They
  counted as Other, without a value. No total changes, older versions in the same
  account go on as before, and names made up by a person or a company still stay
  on the computer. What other computers used gets its value once the sync service
  has this version too. It needs no migration, see
  [Adding model names](docs/cloud-sync.md#adding-model-names).
- Tokens of a model without a known price show "—" as their API value and cache
  savings, not $0.00.
- `install.sh` goes on where the line broke, or starts that file again where the
  server can't. One break during a download ended it, with the words that
  BurnRings was not installed, even when the app was in place and only its
  Node.js was missing.
- `install.sh` also goes on after a break on macOS 27.3, and with any other
  `curl` 8.14. That version reports a broken download as complete, so the script
  said that the app doesn't match its published SHA-256.
- `install.sh` as an update leaves the copy that is still running alone and says
  to quit it and open BurnRings again. It brought that older copy to the front
  and said that BurnRings is open.
- `install.sh --uninstall --purge` waits for the collector. That could write
  figures into the folder just after it was removed. The script now also says
  when the app's line stays in Claude Code's settings.
- An update asked for from a copy that was never moved out of Downloads says to
  quit BurnRings and move it to Applications first. It named a hidden folder and
  sent people to download the app again, which doesn't help.
- After an update in Terminal, **General** no longer names the version before as
  the latest release.
- A first start no longer says "1 needs attention" when nothing is wrong.
  BurnRings doesn't ask Claude Code by itself, and can't ask Kimi Code once its
  sign-in has run out, so their figures grow old. Clock and hint are grey then,
  also in the menu bar, the notch, the widget and on the web page.
- NextReset lists a limit whose reading is old too, as Overview does. Claude was
  missing there until Claude Code had replied once.
- A Mac started without a network shows its rings within about a minute of
  getting one. Before, the wait could grow to half an hour.
- A tool signed in to while the window shows no ring gets its ring about a
  minute later at most, not two. The Mac app now reads each round shortly after
  the collector has finished it.
- A tool's card no longer goes missing, for up to a minute, when its first
  reading arrives just as the window asks for the cards.
- "Collector is starting…" no longer comes back for a minute once Node.js was
  installed or the collector was restarted.
- A source switched off in **Sources** keeps its line until the page is closed,
  so the same switch turns it on again. While it is read, its card says so
  instead of "Not set up".
- An older Fable limit on a current Claude card no longer counts as a source that
  needs attention.
- An older Fable limit no longer looks as current as the Claude card it is on.
  Its ring is dimmed, its number grey with a small clock, and the card says how
  old it is. Where Fable stands for the whole plan, the menu bar, the sidebar,
  the notch and the widget mark it as old too.
- While collection is paused, the overview no longer says that no reset is
  scheduled and every plan has room.
- The dot beside the burn rate kept the whole window busy while it was open,
  which made other animations stutter.
- A stack of accounts stays one stack when it is moved. If cards that don't show
  lay between, moving it could split it in two. Accounts of one source that are
  put side by side again stack again.
- In the overview, "Cache saved" was cut short with room to spare, and a long
  plan payback line ran past the edge of its card. That line now wraps.
- The network mode of the first start has one name in every language. Its button
  under **Sync & Privacy** had another one in Chinese, Japanese, Korean and
  Arabic.
- Sync & Privacy said "Not synced yet" on a Mac that had just signed in and was
  in sync. The page now follows what the collector does by itself.
- While the app is in front, the rings and usage of a computer that has just
  signed in or was removed show within about two minutes. It took up to fifteen.
- Overview no longer falls back from **All devices** to this Mac's own figures
  for a minute when two parts of the app ask for the costs at once.
- An upload the network cut off goes on with the first contact after it. The
  page said "Last synced" while the rest waited for up to fifteen minutes.
- Opened right after launch, Sync & Privacy said that Cloud Sync is not
  available on this collector version, and did not look again.
- Why a sync failed is shown next to **Sync now**, not at the end of the card,
  and a firewall's refusal has words in place of "HTTP 403".
- With a sync service slow to answer, the app could blame the local collector
  for it, or miss the recovery code of a new account.

### Security

- Any program on the computer, also one of another user or in a sandbox, could
  sign the Mac out of sync, change the sync settings, delete the account or erase
  the plan costs. This now needs a key that only you can read, and so does
  BurnRings' line in Claude Code's settings. A program that runs as you is not
  kept out. An app from before this version cannot change the sync or the plan
  costs through a newer collector, and says that it has to be updated. See
  [network boundaries](docs/security.md#network-boundaries).

## [1.5.1] - 2027-01-01

### Changed

- Plan payback now compares a rolling 30-day window of API-equivalent usage
  against your monthly plan fee, avoiding a reset to `0.0×` on the first day of
  a calendar month.
- When Cloud Sync links two or more devices, Overview cost metrics, cache
  savings, and rolling 30-day plan payback unify across all linked devices by
  default, with a one-click `All devices` / `This Mac` switch and active
  30-day usage hints in Plan Costs.

## [1.5.0] - 2027-01-01

### Added

- Rings appear after the first launch with nothing set up. The collector finds
  `agy`, `grok` and the Go key OpenCode saved in their vendors' usual places, as
  it already did for the sign-ins of Codex and Kimi Code. It only reads, never
  renews a sign-in, and sends a token to its own vendor alone. See
  [automatic discovery](docs/configuration.md#automatic-discovery).
- The Claude Code card shows the plan's limits without asking Claude: it reads
  the figures Claude Code saved for its own `/usage`. Open `/usage` there once if
  the ring is missing or old. Asking Claude directly stays a choice.
- The Kimi Code card keeps its last figures, with their time, once the short
  sign-in of Kimi Code has run out, and says that opening Kimi Code updates them.
  A sign-in made at kimi.ai is read too, and sent to kimi.ai only.
- A source without a reading yet has a card with an empty ring. It says whether
  the first reading is under way or a tool has to be opened once.
- A second or third Claude Code, Codex or Grok account can be added in the Mac
  app: **Add source** lists them under **Another account**, and a source's
  details have **Add account…**. The app gives the account a folder and shows
  the command that signs in to it, or takes a folder that is signed in already.
  Accounts can be removed there too. Until now this took editing
  `desktop-connections.json` by hand.
- The OpenCode Go card needs no key with OpenCode 2. Where OpenCode is signed
  in to an account with the plan, it reports the 5-hour, weekly and monthly
  limits itself and the card appears on its own. A key that was entered is used
  as before.
- **Replace cloud totals…** in Settings › Sync & Privacy lowers a wrong
  upload. It shows this Mac's totals in the cloud and on disk, then deletes
  the cloud copy and uploads the current counts. Other devices and the
  sign-in are kept. The sync service has to be updated first.
- Cloud Sync includes Grok Build tokens, so they count on every signed-in
  device and in the League. Collectors send them only once the sync service
  accepts them. Operators apply migration 0004 before deploying the Worker.
- Desktop widgets have rings and each provider's own mark. Small shows the
  plan that needs a look first with all its rings, medium and large list three
  and six plans, and large adds pay-as-you-go balances. With one plan, or two
  in a large widget, each gets the room to be shown big. They say when a plan
  will run out before its reset, when a limit is used up and how old a reading
  is, and stay readable when macOS takes their colors away. Widgets already on
  the desktop keep their place.
- Cards in the Mac app say in one line how a plan is doing: keeping pace,
  running out about two days early, at the alert line, or used up and when it
  is back.
- After GitHub or Google approves a sign-in, the browser returns to the Mac app
  by itself. Pasting a code remains available. This works with the sync service
  as it is deployed today.
- Overview adds up all your linked devices: tokens and API value for today and
  this month, in UTC days, below this Mac's own figures. The web dashboard has
  the same line.
- Sign-in is offered in every network mode. The sheet says what syncs,
  including saved history, prepaid balances and up to 31 days of readings, and
  what is never uploaded. The preview linked there is the first upload. The
  network mode changes only when you press a sign-in button, and comes back if
  you do not finish.
- An expired sign-in is reported, on Overview too. Before, sync stopped while
  the page still said connected.
- Without a connection, or while the sync service has a problem, the app says so
  in your language instead of showing the raw error.
- This Mac can be renamed under **Linked devices**.
- **Remove…** under **Linked devices** signs out a lost or sold computer. Its
  rings and tokens leave your other computers, its uploads and scores stay. The
  removed computer says so, deletes what it had from the others and sends
  nothing more, not even to private circles.
- A long upload, such as the first one with a saved history, says how many days
  are done.

### Changed

- The Mac app no longer asks for a network mode before it shows anything. A new
  Mac starts in **Local + Live Feeds** with provider queries allowed, and
  Overview says so. **Reset news and forecasts** stays off until you turn it on.
  A mode chosen earlier, sources switched off and disabled queries are kept.
  Local Only and disabled queries now also survive the loss of the app's
  preferences.
- On an update with provider queries allowed, an `agy` or `grok` that you use here
  but had not set up before is now read as well. Switch it off in **Sources**, or
  set `USAGE_HUB_AUTO_DISCOVERY=0`.
- `burnrings doctor` calls the AI sources fine only when every tool it found has
  a ring. For each one that has none it says why and what brings it.
- On a Mac without a signed-in AI tool, Overview says to sign in to one. It used
  to say to turn on a source, although all of them were on.
- Grok Build is asked with `--no-auto-update` and Antigravity with
  `AGY_CLI_DISABLE_AUTO_UPDATE`, so a background reading can't update the program.
- Kimi's usage request no longer gives Kimi's own CLI as its platform or sends
  the CLI's device id. Kimi asks clients not to change who they say they are.
- In the Mac app a ring keeps its plan's color whatever is left. At the alert
  line the number turns red and gets a warning sign. Both stay when the reading
  grows old: until the reset there can only be less.
- A plan in order no longer has a green dot. The last line of a card is what
  was used today, and an old reading says its age in the line above it.
- The open notch panel says beside its name which plan needs a thought, and
  nothing while all are in order. A count shows which cards are in view.
- The Mac app's sidebar is quieter. It opens with the app's name, names and
  icons are grey, and the open page stands out. Every page is where it was. A
  narrow sidebar, and one with icons alone, has the sign of a low plan on its
  icon.
- A device stays signed in to the sync service while it is used. The sign-in
  ends after 90 days without use. It used to end 90 days after signing in, used
  or not. This needs the new Worker and an app that reads the new date.
- The privacy notice of the sync service says which versions send quota
  percentages, prepaid balances and reset times by themselves, and how long a
  device stays signed in.
- Signing in is the choice to sync. New connections share remaining quota as
  well as daily token totals, so the other Macs' rings appear with no further
  step. One switch, **Sync across my devices**, pauses this Mac. Joining or
  publishing to BurnBoard is still a separate choice.
- A plan used on two computers is one card with the newer reading. With quota
  sharing on, Claude plans always showed twice, and Codex plans came and went.
  Two accounts are told apart by their reset times and by usage that goes back.
- Existing connections keep their settings. A Mac that synced tokens without
  quota is asked once whether to add it. A paused Mac stays paused, also when
  signing in to the same account again.
- Leaving Cloud Sync and coming back resumes sync if it was on. It used to
  stay off. Automatic publication still has to be chosen again.
- A changed quota is sent within about 6 minutes instead of 15, without reading
  session logs, and opening the window, popover or notch panel fetches the
  other computers' changes. Their cards show when a reading changed instead of
  the start of its hour.
- The Mac app proposes the model, such as "Mac mini", as the device name.
- The first upload of a long history no longer waits for the sync service's
  rate limit. A signed-in device may send 120 requests a minute instead of 30.
  Sign-in, e-mail codes and circles keep their limits. Operators need to deploy
  the Worker. Its settings stay as they are.
- The sync service writes once an hour when a device was last seen, not every
  five minutes. **Linked devices** in the Mac app therefore shows hours or days
  for the other devices, not a minute.
- The sync service deletes hourly quota readings after about a month. It used to
  keep them, although no app reads more than 31 days. The privacy notice says
  so.
- The app, the web dashboard and the command line say that keys and sign-in
  tokens are never uploaded to BurnRings. They said that these never leave the
  computer, but each goes to its own provider to ask for the quota.

### Fixed

- The Kimi CLI sign-in is sent only to Kimi's own addresses. With
  `KIMI_CODE_BASE_URL` set to another host it was sent there too. Such a setup
  now needs `KIMI_CODE_API_KEY`.
- A session whose replies all have zero counters no longer discards the whole
  report of its tool. One such day in the Claude Code logs left BurnBoard,
  the saved history and Cloud Sync without any Claude usage from that device.
- The Grok Build card shows its limit again with Grok 2.0, which dropped the
  request it was read with. Such versions are asked with `grok usage --json`.
- Grok Build tokens are counted again with newer Grok versions, which keep
  their sessions in `agent-host/sessions` inside the Grok folder. The older
  place is still read, and a turn found in both counts once.
- Desktop widgets marked nearly every reading as old ten minutes after it was
  taken, while macOS lets them ask again only after 15 to 60. A reading that
  was current when they asked now counts for 90 minutes.
- GitHub Copilot's mark and ring are a deeper gold on light backgrounds, where
  they were hard to see.
- In Arabic, the number on an account's mark had its gap on the wrong side.
- "Plan payback" in the overview was cut short with room to spare.
- A desktop widget that asked while the collector was taking its first readings
  kept a short or empty list for 15 minutes. It keeps its last answer and asks
  again after two.
- Refusing access on GitHub or Google no longer looks like an expired sign-in.
  The browser goes back to an app that waits for it, and otherwise says that the
  sign-in was refused. Operators need to deploy the Worker for this.
- In a narrow window, everything below the live burn rate on Overview kept
  moving up and down by a few points.
- In Arabic, the app's mark in the sign-in and welcome windows was mirrored.
- On a computer whose clock is some hours behind, Cloud Sync stopped
  downloading at midnight UTC until its own clock got there.
- When a computer is disconnected or removed, the others keep counting the
  sessions that a linked computer has too, such as one that was set up from it.
  Operators need to deploy the Worker for this.

## [1.4.1] - 2026-12-31

### Changed

- The Mac app sidebar footer now shows a compact circular upgrade icon (with
  a circular download progress ring) instead of inline version text, and
  clicking it starts downloading and installing verified updates directly on
  any bundled `.app` without detouring through Settings › General.
- The collector reads the weekly Claude Code, Codex, Kimi and Antigravity
  logs in a second process that exits after each round, so the memory a scan
  uses goes back to the system. Counts are unchanged. Set
  `USAGE_HUB_SCAN_IN_PROCESS=1` to read them inside the collector as before.
  Logs whose results cannot be kept in the disk cache (Claude Code through
  Bedrock, Vertex or a gateway, or an unusable cache folder) are still read
  inside the collector once they pass 128 MB.
  The month view and BurnBoard still read inside the collector.

### Fixed

- Separated install failures from transient background update-check errors so
  a temporary offline check never blocks clicking to install a cached release.
- Pinned patched devDependency overrides (`ws` 8.23.4, `js-yaml` 4.3.3,
  `minimatch` 11.0.31, `@isaacs/nonrecursive-glob-match` 1.1.14) so security
  audits stay clean.

## [1.4.0] - 2026-12-31

### Added

- `install.sh` installs the Mac app with one line and no Node.js on the Mac:
  `curl -fsSL https://raw.githubusercontent.com/0xBigotry7/burnrings/main/install.sh | sh`.
  It checks the release's SHA-256 and installs without a Gatekeeper step. When
  the Mac has no Node.js 22.13 or newer, it downloads the official Node.js 24
  from nodejs.org, checks its SHA-256 and keeps it in `~/.usage-hub/node`. It
  asks for no password and changes no `PATH` or shell profile. `--uninstall`
  removes the app and that Node.js.
- The Mac app looks for Node.js in `~/.usage-hub/node` after every other
  place. When it runs the collector on that copy, the tools the collector
  starts keep the Node.js they would find without the app.
- `burnrings doctor` reports when a [Magpie](https://github.com/yetone/magpie)
  gateway keeps a usage log on this computer: one line with the number of
  log lines and the file size. This is detection only. No line is parsed,
  kept or shown, no card appears, and nothing is uploaded. The files with
  keys and sign-ins in that folder are never opened. Nothing is printed
  when Magpie is absent.

### Changed

- New Cloud Sync connections send daily Overview counters automatically.
  No BurnBoard scan or local history setting is needed. Previously confirmed
  counters are skipped. Manual-only devices keep their existing setting.
- Cloud Sync skips confirmed hourly readings and downloads only changed
  days and hours on compatible servers. Open League reuses deduplicated
  daily totals. Self-hosters should apply the additive
  [0003 migration](docs/cloud-sync.md#worker-rollout-for-operators) before
  updating the Worker. Operators can [monitor costs](docs/cloud-costs.md).
- Linked devices have separate sync budgets on shared networks. Visible
  private circles slow checks from 15 to 60 seconds when scores stay quiet.
- Large first syncs now wait for the server's retry interval and resume
  interrupted uploads from confirmed counters. The Mac allows a longer
  manual sync, and larger account histories fit in a single bounded pull.
- Quota cards remain separate when matching resets lack supporting usage
  readings or the observations conflict.
- My usage, trial ranks and automatic private circle scores include eligible
  synced sessions. Mirrored daily sessions count once. Circle updates still
  send just the two UTC totals with the member alias and circle identifier.
- On Mac, sort and rename individual accounts under Display. Synced cards
  show available hourly trends and priced usage. Set a monthly fee on the
  card to see payback when pricing is complete.
- BurnBoard now has three tabs. **My usage** brings trends and daily history
  together and opens the bundled model catalog on demand. **Leaderboards**
  opens individual public profiles directly. **My circles** keeps private
  rankings separate from public circle totals. The standalone model trends
  page and the duplicate BurnBoard shortcut in Mac History are gone.
- Leaderboards now offers Today, This week, This month and Last month.
  With public downloads enabled, **This week** loads and verifies every
  Tokscale page automatically. All four periods support a local trial rank,
  **Near me**, search and sorting across the complete snapshot.

### Fixed

- A provider's tool or service that answers with one very long line no longer
  stops the collector. Removing paths, keys and addresses from an error
  message took time that grew with the square of the line's length: about
  4 seconds for 64 KB and about 40 seconds for 200,000 characters, during which
  the Mac app and the dashboard got no answer. Now only the start of the line
  is read, which takes a few milliseconds.
- Overview hides likely duplicate Cloud Sync quota cards when a current local
  reading covers the same limits. Matching runs locally and leaves hourly
  history and uploads unchanged.
- Automatically detected tools with no readings, including empty Claude Code
  and OpenCode folders, stay in Sources until usage appears. Explicit choices,
  genuine zero readings and errors remain visible. An old hosted snapshot
  with every limit expired no longer fills the empty card.

## [1.3.1] - 2026-12-30

### Changed

- Creating or joining a private BurnBoard circle starts automatic ranking.
  Circles reuse this device’s Overview totals for the current UTC day and
  month without a separate log scan. Recorded usage counts even when some
  logs are incomplete. Members see exact token totals with no minimum usage.
  Two scores unlock the comparison. Larger circles highlight the top three
  and show your position. Ties that affect the podium share a rank in the list.
  Existing manual memberships keep their settings. You can pause updates or
  withdraw a score. Manual scores, older three-person limits and public
  board rules are preserved.
- BurnBoard draws all 37 achievement badges with fine curves. Select a
  badge to rotate it in 3D. Filters, reports and exported cards keep the
  same artwork for each achievement.

## [1.3.0] - 2026-12-30

### Added

- The Grok Build card shows the tokens recorded in Grok Build's local
  sessions, by model, for today and the current period. BurnBoard and the
  monthly plan value include them. Grok 4.3, 4.5, 4.6 and 4.7 have list prices.
- MiniMax Code has a card with the tokens recorded in its local database.
  BurnBoard can read them too. MiniMax M2.7, M3.1 Flash and M4 have list
  prices, and M3 follows the current one.
- The OpenCode Go card shows the tokens OpenCode used on that plan, and the
  plan's monthly value counts them. The OpenCode card keeps the rest and is
  left out while there is none. BurnBoard still lists all of it as OpenCode.
- A small arrow on a card says that a newer version of its command line is out.
  The plan's page and **Sources** name both versions and show the command that
  installs it, for Claude Code, Codex, Grok Build, Antigravity and OpenCode.
  The newest version is looked up once a day while provider queries are
  allowed. Tools that update themselves are marked in **Sources** only.
- One notification when the sign-in of Claude Code, Codex, Grok Build or
  Antigravity runs out. A click opens **Sources** at the command for that
  account. An extra account now has its own **Sign in…** button there. It can
  be turned off under **General › Alerts & Notifications**.

### Changed

- BurnBoard lists tools with local sessions or saved counters and keeps
  other supported readers under **Add source**. On Mac and web, upgrading
  preserves explicit deselections. ZCode v2 can contribute local usage
  from its read-only SQLite ledger.
- BurnRings can find additional Codex homes on one device. The overview
  reads each discovered profile passively and gives existing accounts
  priority for copied sessions. BurnBoard combines matching sessions once.
  Set `USAGE_HUB_CODEX_DISCOVER_PROFILES=off` to use only configured homes.
- With daily counters enabled, BurnBoard restores the last finished report
  while it refreshes the selected tools. Interrupting a read leaves that
  report intact. Older Codex archives reuse a separate counts-only cache
  across restarts. The current tab and date range stay open.
- Ready accounts remain visible while slower sources finish the first round.
  The dashboard reuses Claude Code and Kimi Code log counters and unchanged
  Antigravity databases across launches. The local Codex cost report caches
  older monthly counts separately. BurnBoard can reuse parsed files, including
  short-lived results for OpenCode, Gemini CLI, Qwen Code and Command Code.
- Codex log scans now reuse local per-file results across restarts. A growing
  JSONL file usually needs only a short prefix check and its new records.
  Token totals and quota windows are still recalculated for the current time.
- Online Mac modes now allow provider queries by default. Local + Live Feeds is preselected on first run. Local Only, explicit opt-outs and Passive sources still block provider queries.
- The default collection method checks recent local quota data for Codex, Claude Code, Grok, Antigravity and Kimi before using a configured account reader. An account without a local reading no longer gets a misleading CLI login prompt.
- BurnBoard opens with local totals and remembers selected sources, including an empty selection. Joined community standings load automatically. The manual score action submits once, and enabling cloud ranking starts a sync immediately.
- New accounts start with a pseudonymous handle. Signed-in users can choose or change their public display name.

### Fixed

- Quitting the Mac app, or installing an update, while the collector is asking
  a provider's tool no longer freezes the app for up to 2.5 seconds. The windows
  close at once and the app waits for the collector in the background.
- At startup a recent Codex quota can appear before the seven-day token scan
  finishes. The Mac app and local web dashboard check for late cards without
  waiting a full minute or asking providers a second time.
- Hosted dashboard reads recover sooner from network outages and intermittent
  denials. Switching the viewer discards cached cards, cookies and late replies.
  Server retry deadlines survive manual refreshes.
- Auto and Hybrid can refresh native AGY and Grok readings before they go stale
  when the default account has an eligible CLI. A delayed local update no longer
  replaces a newer CLI reply, and a five-hour reset leaves the weekly limit intact.
- Finder, Spotlight and Launchpad list the Mac app as BurnRings. Its file keeps the
  first name, which installed copies look for when they update.
- An account that cannot be read is red in the sidebar, and a sign-in that ran
  out is red in **Sources**, as both already were on the card.
- Preserve additional accounts and unrecognized settings when sharing the Mac language preference with widgets. Keep per-account logs, snapshots and Claude Fable readings separate.
- Serialize quota reads for the same CLI profile, reuse identical requests and give the tool time to finish on refresh or upgrade. A cancelled Codex read no longer starts a fallback request. Expired cached tokens and incomplete CLI responses no longer imply a lost login.
- Use a trailing seven-day cost window, account for partial pricing in payback estimates and handle Gemini tiered pricing.

## [1.2.2] - 2026-12-28

### Added

- **Near-instant macOS update detection**: Reduced ETag-cached background update polling from 24 hours to 15 minutes and added a 2-minute throttled activation check when opening the window or bringing the app to the foreground (gated by network consent and non-manual update mode).
- **1-click official plan presets**: Added `OFFICIAL_PLAN_PRESETS` across 11 supported AI coding vendors (Codex, Claude, Antigravity, Kimi Code, GitHub Copilot, Grok, Z.AI / GLM, MiniMax, OpenCode Go, Volcengine Ark Coding, Alibaba Bailian Coding), exposed via `/api/subscriptions` (`catalogPresets`) and rendered as 1-tap chips in macOS Plan Costs.
- **BurnBoard 8-tier Cosmic Ladder & 37-badge Achievement Wall**: Extended tiers beyond 10B Titan to `LV 5 Pulsar (50B)`, `LV 6 Supernova (100B)`, `LV 7 Quasar (500B)`, and `LV 8 Singularity (1T+ with ×N.N multiplier)`. Added 6-category achievements across Web BurnBoard and native macOS SwiftUI — including Daily, Weekly, Threshold Streaks (`100M × 7d`, `1B × 3d`, `1B × 5d`, `10B × 3d`), Consistency, Milestones, and Efficiency/Craft — while keeping Share Card PNGs crisp with the top 6 rarest unlocked badges.

### Changed

- **Unified Overview Value Strip & per-provider costs**: Dissolved the redundant `Token usage` sidebar tab on macOS; Today API equivalent, Cache Saved, Monthly Payback, live Burn Rate, Currency Picker, `Plan costs`, and `Export` now live directly on `Overview` (with a footnote noting quota-only sources excluded from token spend) and inline inside each provider's `PlanDetail`.

### Fixed

- **Cloudflare Workers OAuth & Email OTP compatibility**: Switched outbound `fetch()` calls in `league/accounts.mjs` from `redirect: 'error'` to `redirect: 'manual'` (still refusing all 3xx redirects without following them) and trimmed OAuth credentials, fixing `TypeError` failures on Workers compatibility dates prior to `2026-12-22`.
- **Codex Pro Lite & Kimi Max auto-pricing**: Fixed `collector/providers/codex.mjs` to forward `planType` (formatting `prolite` → `"Pro Lite"`) and updated `collector/subscriptions.mjs` to match `Pro Lite` (`$100/mo`) before `Pro` (`$200/mo`), plus `Kimi Max` (`¥699/mo`).
- The Mac collector enforces privacy choices before first launch and after downgrade. Public feeds, live provider queries, background sync and publishing have distinct controls.
- Optional hourly quota sync shows separate device readings. Local history retains old samples privately. Daily sync accepts all eight log sources and filters disabled sources. Linked devices can reconnect without exhausting the active-device limit.
- Cloud previews use the sender’s batch serializer. Device names default to a generic label and new social sign-ins receive a pseudonym.
- Five additional CLI configuration flows survive restart. Grok Bot and AGY support local discovery. Passive agent preview avoids provider commands. The desktop and headless collectors enforce exclusive ownership.
- BurnBoard reads all eight sources on Mac and web. Background retention requires explicit configuration. API equivalents and net cache savings are optional on eligible PNGs.
- Monthly payback pairs costs with local calendar-month usage. The web dashboard shows quotas before aggregate metrics, and the Mac login handoff has a single primary action.

### Upgrade notes

- Review [network permissions](docs/configuration.md#choose-network-access) after upgrading. Live provider queries and hourly sharing start off.
- Operators should [migrate existing D1 tables](docs/cloud-sync.md) and deploy the matching Worker before distributing clients. Fresh installations use the updated schema.


## [1.2.1] - 2026-12-28

### Added

- Passive Antigravity collection can read Gemini five-hour and weekly limits
  directly from the official CLI through `burnrings agy-statusline`.

### Changed

- OpenCode log collection now uses just the native data directory. If you
  used an Orca-managed profile, [select its data directory](docs/configuration.md#opencode-local-logs)
  with `XDG_DATA_HOME` to keep reading that profile.

### Fixed

- Grok Bot weekly usage on macOS now works with both the new `.kblob` cache
  and older `.blob` files. If both exist for one account, the new format wins.

## [1.2.0] - 2026-12-28

### Added

- **Brand & visual identity**: Rebranded across the CLI, web dashboard, and
  macOS app to **BurnRings**, **BurnBoard** (rankings & global standings), and
  **NextReset** (reset calendar & forecasts), featuring the new Solar Liquid
  Glass app icon and full-width pace beads on quota rings.
- **Unlimited local history & opt-in Cloud Sync**: Local SQLite history now
  retains unlimited tiered history (raw samples, hourly rollups, and daily
  rollups) with opt-in Cloud Sync backed by 4-channel passwordless
  authentication (GitHub, Google, 6-digit email verification code, and Recovery
  Code), an **Outbound Transparency Inspector** for auditing every uploaded
  payload, and a first-run privacy onboarding flow.
- **macOS Settings & alerts**: Reorganized into an Apple-HIG 4-tab Settings
  window, added a **Reset Beacon** history chart, switched alert thresholds to
  remaining percentage (`5%`–`50%`), and surfaced the sidebar footer update
  pill with live download progress.
- **API value, FX, auto-inferred payback, burn rate & export**:
  - Offline-first API equivalent cost and gross/net prompt-cache savings across
    frontier and domestic models with optional live catalog refresh.
  - 15-currency exchange-rate conversion prioritizing `USD · CNY · JPY · SGD`
    first, backed by offline floor rates and all-or-nothing live FX validation.
  - Zero-typing **Auto-Inferred Subscription Payback (`×`)** that reads
    explicit plan prices (e.g. `"$20/月"`, `"$100/月"`, `"¥99/mo"`, `"S$30/mo"`)
    and well-known vendor plan tiers across multi-account setups while always
    honoring manual overrides in `~/.usage-hub/subscriptions.json`.
  - Live burn rate (`tok/min` and output `tok/s`) with native timed throughput
    and rolling wall-clock fallback, plus privacy-safe 4-file CSV/JSON export
    (`/api/export`).
- **Domestic & relay quota adapters**: First-class adapters and `burnrings
  configure` flows for Z.AI / GLM (BigModel CN & Global), MiniMax M Plan,
  Volcengine Ark, Alibaba Bailian (`bl` CLI), and New API / One API / Sub2API /
  Custom Relay endpoints.
- **Multi-CLI passive local token log parsers**: Zero-network local session
  log scanners for Kimi Code, Antigravity, OpenCode, Gemini CLI, Qwen Code,
  and Command Code feeding both dashboard telemetry and BurnBoard rankings.
- **Headless multi-machine agent & fleet aggregation**: New `burnrings agent`
  subcommand with `--passive-only` isolation for headless servers and
  `/api/fleet/*` hub aggregation across devices.
- **Attribution**: Added verbatim MIT license notices and upstream attribution
  for [`Javis603/token-monitor`](https://github.com/Javis603/token-monitor) and
  [`junhoyeo/tokscale`](https://github.com/junhoyeo/tokscale) in
  [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and
  [`docs/attribution.md`](docs/attribution.md).

## [1.0.0] - 2026-12-27

### Added

- Quota pace markers on rings in the macOS app and browser dashboard compare
  remaining allowance against an even pace over the window. Hide them under
  **Settings › Appearance › Show time markers on quota rings** on the Mac or
  **Manage › Time markers on rings** on the web.
- **Reset calendar** in the macOS app (`--demo-page resets`) separates weekly,
  monthly, and 5-hour deadlines and lists early recoveries and refills
  confirmed in local history over the past 30 days (`/api/resets`). Opt-in
  **Reset news and forecasts** (`--demo-reset-feed` in offline demos) reads the
  normalized public feed in [`worker/resets/`](worker/resets/README.md). See
  [account resets and public forecasts](docs/architecture.md#account-resets-and-public-forecasts).
- CLI: `ai-usage-hub status [--json]` prints live quotas, pace, balances, and
  today's observed tokens from the terminal; `ai-usage-hub doctor [--json]`
  runs a read-only local health and permissions check without printing secrets.
- Web dashboard: burn-rate exhaustion forecasts and safe daily/hourly pace
  budgets on over-pace windows, 1-click copy setup command and hide controls on
  unconfigured cards, a `90%` warning threshold, `M` and `?` keyboard shortcuts
  with footer hints, ISO-4217 currency formatting for prepaid balances,
  `/display?hide=...` / `?only=...` kiosk filters, and end-to-end custom
  `USAGE_HUB_PORT` passthrough.
- macOS app: one-click update pill with live download progress in the sidebar,
  notch footer, and popover header for official releases (non-destructive
  reminder for local builds), plus strict GitHub download host verification,
  SemVer prerelease comparison, and 100% 8-language localization coverage.

### Changed

- The browser pairs a ring with its own deadline and hides empty token totals.
- The Mac fits complete cards where space allows and distinguishes accounts in
  the sidebar. History decoding now validates timestamps and avoids creating a
  new date formatter for every point.

### Fixed

- macOS app: a Claude Code or Codex account with no recent tokens in this Mac's
  logs said it "reports only how much of each limit is used, not tokens". It now
  says that the logs have none for it, and that limits cover the whole account
  while tokens are counted only from logs on this Mac. The Token usage page no
  longer lists such an account among the sources that report only percentages.
- A split terminal paste could expose the beginning of a hidden answer and
  save the rest before it. The line editor now preserves the cursor and
  writes only the prompt.
- A collector restart preserves the last available web reading. A sign-out
  clears the previous data even when older requests are still pending.
- Measured billing dates take priority over monthly estimates. A weekly
  capacity can no longer be used to convert a monthly allowance into tokens.
- Balance spending restarts when the currency changes. Repeated snapshots
  cannot confirm a new recovery on their own.

## [0.12.0] - 2026-12-25

### Added

- League: the **Tokscale** tab of the report page is now the **Global board**.
  For this month it combines the public leaderboards of Tokscale, Viberank and
  clawdboard and shows your estimated place, the rows around it and the source
  of each row, with a filter by site. Mark your own public handle with **This
  is me** so that you count once. The two new sites are asked only after a yes
  of their own; an earlier yes to Tokscale is kept. Today and last month stay
  with Tokscale. The Mac app has the same board. See [Global board](docs/league.md#global-board).
- League service: a new nickname or circle name that holds a blocked word is
  refused, and the page asks for another one. Operators keep their own list; run
  `league/circles.sql` before deploying the Worker. See
  [League](docs/league.md#optional-community-service).

### Changed

- Releases reach npm through trusted publishing only, without an `NPM_TOKEN`
  secret.

## [0.11.0] - 2026-12-25

### Upgrading

- Percentages now say what is left. In 0.10.2 the web dashboard, `/display`,
  the copied summary and the macOS menu bar showed the share used. Alert and
  warning thresholds still count what is used, and the API still reports
  `usedPercent`.
- macOS app: it opens as a window, and the menu bar item is off until you turn
  on **Menu bar icons** under Settings › Other places. Alert settings carry
  over.
- Hosted dashboard: deploy it again. The copy from 0.10.2 keeps 16 sources per
  upload and drops the fields this version adds. The tables are now applied
  with `wrangler d1 migrations apply`. This version adds no table, but a
  database made with the earlier `d1 execute` command needs that migration
  recorded once. See
  [configuration](docs/configuration.md#a-database-made-before-migrations-were-tracked).
- `CODEX_USAGE_URL` is no longer read. See Security.
- Scripts: the collector's API answers an unknown address with the code
  `not_found` in `error`, where it said `Not found`, and a wrong method with
  405 instead of 404. `ai-usage-hub configure capacity` exits with status 2
  after a mistake in the command, where it exited with 1.

### Added

**macOS app**

- A dashboard window with a sidebar: the overview, a page for every source,
  pay-as-you-go balances, token usage, history and the settings. It follows
  light and dark mode and has a Dock icon. A switch at the foot of the
  sidebar stops the collector and starts it again.
- Plan cards draw every limit that can stop work as a ring, red from the alert
  threshold. Limits on one allowance sit inside each other and the longest
  window leads, so a nearly spent month is not hidden behind a fresh week.
  Click a ring to choose the limit the reset bar counts down. Cards and the
  lines on them can be dragged into any order.
- A panel that opens out of the notch, with a stand-in on screens without
  one: always there, on hover, or off, which is the default. A desktop widget
  in three sizes, which runs in the App Sandbox.
- A Sources page that turns each source on or off and sets its tool, folders
  and keys. Codex, Claude Code, Grok Build, Antigravity and Kimi Code can be
  read passively (local data only), actively, or both. The choices are kept
  in `~/.usage-hub/desktop-connections.json`, mode `0600`, keys in plain text.
- Eight languages, following the system unless one is chosen: English,
  Simplified and Traditional Chinese, Japanese, Korean, Arabic, Spanish and
  French.
- A daily look for a new release. A released app can install one after
  checking its checksum, version and signature; a copy built on your own Mac
  only reminds. **Only on request** stops the daily request to GitHub, and
  `USAGE_HUB_UPDATE_REPO=owner/name` at build time follows a fork's releases.
- **Report a problem…**, launchers for the Gemini and Muse apps,
  `USAGE_HUB_BRAND_NAME` and `USAGE_HUB_BRAND_MARK` for an installation's own
  name and mark, and `--demo`. See the
  [macOS guide](apps/macos-menu-bar/README.md).

**Web dashboard**

- Pay-as-you-go sources (DeepSeek, OpenRouter) have a strip of their own, here
  and in the macOS app: the balance, what was spent over the last seven days,
  and roughly how many days are left at that pace. A top-up is not counted as
  spend.
- Manage can switch keyboard shortcuts off, and offers Sign out on a hosted
  page. `/display` can pause its page turning and remembers Keep awake.

**Collector and sources**

- OpenCode Go, Grok Build and Antigravity as sources. Grok Build and
  Antigravity are read through the vendor's own tool (`USAGE_HUB_GROK_BIN`,
  `USAGE_HUB_AGY_BIN`). A Meta Muse card is kept by hand: `USAGE_HUB_MUSE_FILE`
  turns it on, and the form at `/muse` on the collector saves the figures.
- Claude Code plan limits (5-hour, weekly, per-model and Fable), where 0.10.2
  showed token counts only. With `USAGE_HUB_CLAUDE_BIN` set, Claude Code
  answers a `get_usage` control request, with no prompt and no model call.
  `USAGE_HUB_CLAUDE_SIGNIN_DIR` gives usage a sign-in folder of its own,
  `USAGE_HUB_CLAUDE_OAUTH_USAGE=1` reads the stored token instead, and
  `collector/claude-statusline.mjs` is a status-line fallback. See
  [configuration](docs/configuration.md#subscription-quota-opt-in).
- Codex limits come from `codex app-server` when `USAGE_HUB_CODEX_BIN` is set,
  so Codex renews its own sign-in. The stored sign-in remains the fallback.
- Several accounts of one source on one Mac, each read through its own
  sign-in folder or key. Extra accounts stay on this Mac unless they are set
  to publish. See
  [configuration](docs/configuration.md#several-accounts-of-one-source).
- `/api/sources` and `/api/widget` for the macOS app, `since` on
  `/api/history`, and `HEAD` wherever `GET` is answered. The snapshot gains
  `gauge` (the rings of a card), `branding`, `collector.pollIntervalMs` and
  `collector.cloud` (how cloud sync is doing), and `/healthz` gains `state`.
- `KIMI_CODE_HOME` and `USAGE_HUB_DB` can be set in `~/.usage-hub/env`, and a
  path there may start with `~/`. `USAGE_HUB_PROVIDERS` and
  `USAGE_HUB_DISABLE_PROVIDERS` take `;` or a space as well as a comma, and
  the log reports a name that is no source's.

**Command line and npm package**

- `ai-usage-hub --no-open` leaves the browser alone, and `help` and `version`
  work as commands.
- `ai-usage-hub configure opencode-go`. Without a terminal, `configure` reads
  each answer as a line of input, and a capacity may be written `10M`.

**AI Usage League**

- An optional page, off until you turn it on: under Settings › General in the
  Mac app, or under Manage on the local web dashboard. It reads the Codex,
  Claude Code, Kimi Code and Antigravity logs on this machine and shows token
  totals by source or model over any UTC range, in the app's eight languages.
  Reports from other devices can be imported, and share cards saved as PNG.
- Share cards print a title for how the period was worked, one of 24, with the
  figures behind it. The rules are in [the League guide](docs/league.md#titles).
- Public standings from Tokscale to compare with locally. The League asks
  before the daily download from tokscale.ai, which can be paused. Taking part
  is a separate choice: community standings, Open League and invitation-only
  circles each take an explicit submission, shown to you before it is sent,
  and **Withdraw** removes it.
- A reference service in `league/` for those who host their own standings:
  apply both SQL files and deploy the Worker, again after every update. See
  [the League guide](docs/league.md#optional-community-service).

**Documentation**

- A README that opens with the macOS app, a guide to everything in the app,
  and Chinese versions of both.

### Changed

**macOS app**

- The menu bar item shows up to six plans in the order of the cards, each with
  its mark and the share left. Beside a notch it shows only the plan with the
  least left, because macOS hides an item that does not fit. **Open
  Dashboard** in its panel opens the app's window, where it opened a web
  address.
- The alert threshold can be set from 50% to 95% used, in steps of 5.

**Web and hosted dashboard**

- Figures and dates are written in English whatever the browser language,
  keeping the reader's 12- or 24-hour clock. Money always shows its cents.
- The bars on a card are the past 24 hours, one per hour, with a gap where
  nothing was read.
- `/display` shows the limits closest to running out when a source has more
  than three, and scales to the screen from 480×320 up.
- A hosted upload takes up to 32 sources instead of 16, and a source nobody
  has pushed for seven days leaves the page.
- An open hosted page reads the week of history once and then only what is
  new, where it used up the D1 free plan's daily reads in about two hours.
- `npm run generate:cloud-secrets` replaces working secrets only with
  `--force`, and `npm run configure:cloud` takes the dashboard's own address,
  with or without `/api/ingest`. See
  [configuration](docs/configuration.md#optional-cloudflare-deployment).

**Collector and sources**

- One source that is slow to answer no longer holds back the others. A round
  is shown after three seconds at the latest, and a late source when it
  answers. Cloud sync runs beside the round, and the history database is
  written only when a reading changes.
- A vendor that answers HTTP 429 is not asked again three seconds later. A 403
  from a proxy or a firewall is shown as "Access blocked (HTTP 403)" and tried
  again, where it said that the key or sign-in was refused.
- When the Codex logs name no current subscription cycle, the 7-day sum is
  reported as `rolling_7d` ("Past 7 days") and no longer as the cycle.
- A `USAGE_HUB_PORT` that is no port or a `USAGE_HUB_HOST` that is not this
  computer's ends the collector with one sentence. When its port is taken it
  no longer advises another port, where neither the web dashboard nor the
  macOS app would look. It stops within two seconds of being asked.

**Command line and npm package**

- `ai-usage-hub` serves the web dashboard itself, and the npm package has no
  dependencies. The page carries a Content-Security-Policy: it may load its
  own files and reach the collector on this computer, and nothing else.
- It uses a collector that is already running, such as the macOS app's,
  instead of giving up, and stops its own when the terminal is closed.
- The page is served on both loopback addresses unless `HOST` is set, so
  another program on the port can no longer answer `http://localhost:3000`,
  and it works when `PORT` moves it off 3000.
- It stops with one line and exit status 1, before anything is started, when
  the dashboard port is taken, when `PORT` or `USAGE_HUB_PORT` is not a port
  from 1 to 65535, when `HOST` cannot be listened on, or when the built pages
  are missing.
- `ai-usage-hub menubar` swaps the new app in only when it is unpacked whole,
  opens a copy that is already in `/Applications` instead of adding a second
  one, and refuses an Intel Mac, where the prebuilt app cannot start.
- From a source checkout, `npm start` runs `ai-usage-hub`.
- Releases, forks' too: a tag that does not match `package.json` or has no
  changelog section stops the release, and the GitHub release stays a draft
  until the npm package is published, with a provenance statement.

### Fixed

**Collector and sources**

- Token totals from local logs:
  - archiving a Codex thread no longer lowers "today" and the weekly total;
  - a Claude Code project folder that is a link to another folder is counted;
  - one damaged log line with an impossible count is skipped and the total
    marked approximate, where it was shown as the day's total;
  - before the first turn of the day, "Tokens recorded today" says 0, where
    it said "Not available".
- Readings keep the time they were taken. A fallback or relayed reading no
  longer carries the time of the poll, so an old one is marked stale. A
  source that is not ready is never counted or labelled as live, and a window
  past its reset is no longer shown as the current figure.
- Missing numbers stay missing. A Codex answer without a credit balance or a
  percentage showed 0, and the hosted dashboard turned a missing time into
  "now" and a non-numeric percentage into 0.
- An answer that is not the usage document (an empty object, an error sent
  with HTTP 200) is an error on the card. It was shown as a live source with
  nothing to report.
- Closing the lid no longer turns sources to **Unavailable**. Requests cut off
  by sleep are not counted as failures, and a source whose request got no
  answer is asked again as soon as the computer wakes.
- OpenRouter: a key limit that never resets is measured against everything the
  key has spent, and a key without a spending limit says what it spent this
  month and reports no monthly reset. DeepSeek: an account whose money is in
  the USD balance showed "¥0".
- Codex no longer says that the sign-in has expired on a machine where it was
  never signed in, or is signed in with an API key.
- Signing out of a source sticks: a timeout right after it no longer brings
  the previous account's reading back. A token capacity set with `configure
  capacity` shows on the next round, not up to five minutes later.

**macOS app**

- The app supervises its bundled collector: an unexpected exit or a hang
  restarts it with bounded back-off, a healthy collector already on port 4317
  is never duplicated, and a collector whose app was killed stops by itself.
- Launching no longer freezes while the app looks for Node.js, and right after
  launch the app says "Collector is starting…" instead of showing a
  connection error.
- A quota alert is sent once per cycle, also when the source reports the reset
  a few seconds differently on each reading.

**Web and hosted dashboard**

- Usage cards no longer wait for the history request, and every request has a
  time limit, so a refresh that never answers no longer freezes the page. A
  failed load says what went wrong and what to do.
- Ages and staleness are re-evaluated on a clock, so a page that cannot reach
  the collector stops showing "Live". It looks again every 10 seconds while
  the collector does not answer.
- Estimated balances keep their "≈" on `/display` and in the copied summary,
  and an overdrawn balance reads "-$3.20" instead of 0.
- In a narrow window the buttons move under the title instead of running off
  the right edge. Shortcuts no longer fire on a held key or with Shift, small
  grey text meets 4.5:1 contrast, and forced-colours mode is supported.
- Hosted: an older or replayed push no longer overwrites a newer reading, and
  the sign-in says when no view code is set, when the address is plain http,
  or when the server cannot be reached, where it said "Incorrect view code"
  for all of them.

**Command line and npm package**

- `ai-usage-hub configure`: arrow keys and Ctrl-U edit a hidden answer instead
  of being saved into the key, and answers pasted together reach their own
  questions. A capacity such as `0x10` or `1e6` is refused.
- `configure` and the cloud scripts keep the comments and other lines of
  `~/.usage-hub/env` and honour `USAGE_HUB_ENV_FILE`.

### Security

- With `USAGE_HUB_HOST` set to a network address, the collector answered any
  computer that sent `127.0.0.1` as its Host header. It now answers this
  computer only, and says so when it starts.
- A malformed request could end the collector, and any web page open on the
  same computer could send one. It is now answered with an error.
- The undocumented `CODEX_USAGE_URL` is gone. It sent the Codex sign-in token
  to whatever address the environment named, plain HTTP included.
- A damaged Codex `auth.json` could put a few characters of the file on the
  card, in the log and in cloud sync. Before a snapshot is pushed to a hosted
  dashboard, local paths, email addresses and any key or token quoted in an
  error are now taken out, and the hosted dashboard removes them as well.
- When `USAGE_HUB_CLOUD_URL` changes while the collector runs, the viewer
  session of the old dashboard is no longer sent to the new address.
- Vulnerable web and build dependencies are upgraded or overridden, and CI has
  an audit gate for high and critical advisories. See
  [dependency security](docs/dependency-security.md).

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

[Unreleased]: https://github.com/0xBigotry7/burnrings/compare/v1.6.0...HEAD
[1.6.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.6.0
[1.5.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.5.1
[1.5.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.5.0
[1.4.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.4.1
[1.4.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.4.0
[1.3.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.3.1
[1.3.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.3.0
[1.2.2]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.2.2
[1.2.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.2.1
[1.2.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.2.0
[1.0.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v1.0.0
[0.12.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.12.0
[0.11.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.11.0
[0.10.2]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.10.2
[0.10.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.10.1
[0.10.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.10.0
[0.9.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.9.1
[0.9.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.9.0
[0.8.3]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.8.3
[0.8.2]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.8.2
[0.8.1]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.8.1
[0.8.0]: https://github.com/0xBigotry7/burnrings/releases/tag/v0.8.0
