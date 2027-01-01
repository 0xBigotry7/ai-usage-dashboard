# BurnBoard

Open **BurnBoard** in the web dashboard or the Mac sidebar. BurnBoard reads selected local logs on open so you can see your token totals and make a share card. You can also try a watermarked sample on the [local report page](http://127.0.0.1:4317/league/). A hosted dashboard cannot read the remote machine’s logs.

![Sample BurnBoard cards for Ice, Aurora, Solar and Titan](images/league-cards.png)

*Watermarked synthetic reports. These scores cannot enter standings.*

## Explore BurnBoard

Selecting Codex includes [separate local Codex homes](configuration.md#several-accounts-of-one-source).
The overview shows qualifying profiles separately. BurnBoard groups their
counts under Codex and merges matching daily session fingerprints. A change
to the set of homes invalidates the previous combined preview. Shared logs
from accounts used in the same folder cannot be separated reliably.

With daily counters saved, **My usage** shows the last completed report for the same tools, profiles and history range while local logs refresh. Without saved counters, the first tool with results can appear before the others finish. The report updates in place and keeps the selected tab and date range. Previews stay on this device and cannot be shared or submitted. If you deselect every tool, BurnBoard waits for a new selection.

- **Mac**. In **Settings → Sync & Privacy**, select **Live Feeds** or **Cloud Sync** to reveal **Show BurnBoard in sidebar**. Open **BurnBoard** to read the enabled sources. Use **Cards & settings** to change the selection. Returning within a minute reuses the last report. Importing device reports protects them from automatic replacement. **Local Only** hides the online features.
- **Web**. Choose **Manage → Show BurnBoard**, then open **BurnBoard**. The embedded dashboard reads selected sources automatically. A direct link to the standalone local report page waits for **Read local logs**. Use a supported loopback address on port 3000 or the dashboard port you configured.
- **Network access**. On a Mac-managed collector, **Live Feeds** allows public lookups. Uploading scores and using private circles require **Cloud Sync**. Creating or joining a [private circle](#circles-and-open-league) enables automatic ranking for that circle. Standalone CLI installations use their own settings. The report and PNG are generated on the device.

<details>
<summary>See the first local report on desktop and mobile</summary>

<p>
  <img src="images/burnboard-web.png" width="77%" alt="Desktop BurnBoard after the automatic local scan, showing the monthly total and contribution calendar">
  <img src="images/burnboard-narrow.png" width="22%" alt="Narrow BurnBoard view with the same monthly total and the local scan result">
</p>

Both examples use synthetic local logs and public standings. Reproduce the views with a separate Playwright installation via `node scripts/test-burnboard-navigation.mjs /tmp/burnboard-previews`.

</details>

A regular scan covers the current and previous UTC months. **Include all retained logs** removes the cutoff for a manual read, subject to parser and report size limits. Imported files can contain older rows. The first observed date alone cannot establish full coverage. The embedded view receives token counts and splits, dates, source and model labels, device grouping and available diagnostics. Sample reports and session keys stay outside that view.

### Where to find each view

- **My usage** contains trends, the activity calendar and sortable daily history. Select a colored date for that day's token mix. Periods follow the calendar of this computer and weeks start on Monday. The records themselves are kept by UTC day: the page says at what local time they change over, and usage after that hour counts as today until midnight here. From then on it belongs to the new day. East of Greenwich a new day begins with its first UTC hour. Leaderboards, circles, comparisons and **Inspect counters** use UTC days. Rolling windows include today. All time covers available records. Missing dates stay blank.
- **Leaderboards** opens on **This month**. Choose **Today**, **This week**, **This month** or **Last month**. The [Tokscale board](#tokscale-public-standings) shows public users and a local trial rank across all four periods when a complete snapshot and your usage are available. Select a handle to see that user’s profile for the same period. Model and tool lists default to your own usage. **Public circles** shows totals for listed groups in Open League.
- **My circles** shows your memberships and [private rankings](#circles-and-open-league). Here you can create or join a circle and manage automatic updates.

Charts give each model and tool its maker's color, as on the cards. Several of one maker stand side by side in shades of it. What has no known maker is grey.

### Model details and data sources

- Select a model in **My usage** to see recorded usage alongside catalog details. Rates labeled **BurnBoard** come from the report’s own price table. If a model has no catalog match, its usage remains visible and you can search for a related model.
- Open **Model catalog** from the model list or a model’s details. BurnBoard loads the catalog on demand from the local bundle. Compare up to three models with **Add to comparison**. Check the snapshot date before relying on provider list prices per million tokens. Actual charges can vary. Missing prices are unknown. Benchmark variants, dates and sources remain separate.
- BurnBoard and its report page support English, Simplified and Traditional Chinese, Japanese, Korean, Arabic, Spanish and French. The browser starts with your first supported language and remembers the language you choose on either page. The Mac view follows the app. Both views support light and dark themes.
- **Open source & data** shows the revision, source terms and changes. The catalog is a static, normalized snapshot from [Tokscale](https://github.com/junhoyeo/tokscale/tree/fa4556adde26cad9631d6f888556d4ff27306977/packages/frontend/src/content), Epoch AI and LMArena under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), plus models.dev under MIT. See [data notices](../collector/league/atlas/DATA-NOTICES.txt) and the [QR generator notice](../collector/league/atlas/QR-NOTICE.txt). No Tokscale frontend code, Terminal-Bench dataset, upstream accounts or submissions are bundled. Weekly CI builds a review artifact only, never publishes it or pushes to main. To update a release, review the data terms and run `node scripts/league-data.mjs /path/to/tokscale/packages/frontend/src/content FULL_COMMIT_SHA` and review the diff. Changed notice text stops the importer.

### One entrance per person

BurnBoard keeps the community credential, circle keys, season history and manual retention choice in the storage of the client where you made that choice. Saved counters are separate and live on the collector machine.

| Entrance | Where it keeps them |
| --- | --- |
| `http://127.0.0.1:4317/league/` in a browser, and the web dashboard opened as `http://127.0.0.1:3000` | That browser's storage for `127.0.0.1:4317` |
| `http://localhost:4317/league/`, and the web dashboard opened as `http://localhost:3000` (what `burnrings start` opens) | That browser's storage for `localhost:4317` |
| **BurnBoard** in the Mac app's sidebar | The app's own web storage |
| **Cards & settings** in the Mac app | The app's preferences |

A circle joined in one entrance is absent from the others. A score reviewed in a second entrance gets a second credential and stands on the board as a second entry, and **Withdraw** or **Leave** removes only the entries of the entrance it is pressed in. Choose one entrance for everything you submit. If you have used several, withdraw or leave in each of them. Nothing moves a key from one entrance to another. The Community tab on the standalone report identifies the current client. **My circles** shows only memberships saved in the current client.

### Circles and Open League

**Create or join.** Choose a nickname in **My circles**. Create a circle and send your friend the invitation privately, or paste a code in **Join by invitation** and preview the listing policy. Leave public listing off to keep the circle private. If the owner lists it, **Leaderboards → Public circles** shows the circle’s name and combined score publicly once three members have scores for that period. A challenge card contains a rank and installation QR. Joining requires an invitation.

**Automatic ranking.** Creating or joining a circle starts automatic updates. For a membership saved before this feature, select **Enable automatic ranking** in that circle. This requires a compatible service and cloud access. The anonymous community board and public Open League have separate controls.

- Circles reuse the current local Overview counters and include eligible daily rows from other linked devices. **My usage** and all four trial periods apply the same [deduplication rule](cloud-sync.md#what-the-cards-mean) to completed scans. Manual imports, display previews and the current report do not feed automatic scores. The two views can differ when sources, retained history or refresh times differ. A circle never requests another log scan. The two counters cover the current UTC day and calendar month, independently of the visible date range or any history filters. The local cost tile still uses local calendar boundaries. Private members see exact token counts, including usage below 1,000. Earlier clients report whole thousands. Public listings still sum only whole thousands per participant.
- A source with incomplete logs contributes its recorded tokens. The local status says “Counted so far”. Until the collector produces a current snapshot, the app waits for its next update. A missing reading is distinct from a measured zero.
- Automatic updates exclude imported reports, previews, sample data, daily history and model or tool details. They can raise a score but cannot lower it or replace a manual submission. To switch a period from manual to automatic, withdraw that score and resume updates.
- While visible, the selected circle checks the standings about every 15 seconds. After a quiet minute it waits 30 seconds, then up to 60 seconds. Returning to the view or publishing a score prompts a fresh check. The dashboard updates the underlying totals on its normal collection cycle. Keep the web view open and visible. On Mac, the running menu bar app also checks about once a minute in the background with **Cloud Sync**, BurnBoard and collection enabled. Quitting the app stops those checks.
- **Pause updates** keeps existing scores. **Withdraw this score** removes the selected period and pauses updates for that circle. Automatic scores disappear from standings when their UTC period ends. The service removes older automatic scores on the next update and expires stored scores after 90 days without an update.

**Reading the standings.** A [two-member circle](images/zh-Hans/burnboard-circle-duo-narrow.png) compares both totals side by side. A larger circle with only two scores shows a ranked list. Once three people have scores, the [podium](images/zh-Hans/burnboard-circle-group.png) highlights the top three and shows your position and gap. A longer list includes every ranked member, with your row pinned on other pages. A tie affecting the podium returns to the list so tied members share their rank.

**Who can see usage.** Members see aliases and totals once two people have a score for the same period. If any score still carries the previous three-person rule, that period needs three contributors until the older scores are replaced or withdrawn. In a small group, changes in totals can reveal when someone works. Open League shows public aliases and scores at 20 entries. Circle membership does not enroll you there. Scores are self-reported and reflect only those who participate.

**Manual sharing.** Review the period and destination before confirming a manual score. Each board keeps one score per member and period. Model and tool breakdowns are optional and appear only in aggregate charts with at least three contributors per category in a circle or five in Open League. Daily sharing is off by default. It shows the same audience up to 31 recorded UTC dates with at least 1,000 tokens and the daily totals rounded down to thousands. Replacing a score without daily sharing removes those details.

**Open League periods.** Each period has its own standings. A day uses `YYYY-MM-DD`, a calendar month uses `YYYY-MM`, and a date range uses both dates. An all-time entry uses `all`. A custom range and a monthly preset have distinct standings even when their dates coincide. Entries for different windows never add together. Periods start in 2020 or later. Each member can keep up to 120 periods per board. The service returns the 5,000 highest scores plus the member’s own row and place if lower.

**Membership and invitations.** Use a pseudonym. Names allow up to 24 characters from letters, digits, spaces and `. _ - ' ·`. The reference service sees your IP and stores aliases and digests of per-board keys. Anyone sharing the client profile has access to those keys. Lost keys cannot be recovered. Keep that client and origin until you leave. Leaving deletes all your results in the circle. The owner can view members, remove them, rotate or revoke invitations, or dissolve the circle. Invitations expire within 30 days and have a use limit. The secret code is in the link fragment, which browsers omit from the landing page request. Revoking a link keeps existing members. Removing a member revokes the active invitation.

## Local history

Repeated reads check file metadata and recalculate UTC dates and deduplication
for the selected logs. BurnBoard can read existing Codex, Kimi Code and
Antigravity [dashboard caches](configuration.md#local-log-caches). The local
cost report and BurnBoard also share temporary results. Claude Code reports
keep their original session keys in memory so they still match saved history.
Files outside the dashboard caches can require a first read after a restart
or after ten idle minutes. OpenCode, Gemini CLI, Qwen Code, Command Code and Grok Build
use a smaller memory cache with a two-minute idle sweep. Without daily retention, a wider
BurnBoard read creates no additional disk cache. With retention enabled,
Codex archives older than a week can reuse counts across restarts under
`~/.usage-hub/league-history/cache/codex-board-v1/`. Changed or compressed
files may still need a fresh parse.

**Keep daily counters** is optional and starts off. It controls saved local history. Cloud Sync automatically uses current UTC month counters from Overview for eligible primary sources, including when this checkbox is off. Check it before **Read selected logs** to include and update saved counters for that scan. Your client remembers the checkbox. The collector keeps daily counts, model buckets, optional counter diagnostics and one-way session fingerprints in `~/.usage-hub/league-history/`. It excludes raw log text, imported reports and public profiles. Fingerprints can be linkable. Files persist until deleted and are shared by local clients of the same collector.

The collector also keeps one display copy in `last-report-v1.cache` in
the history folder. It replaces this file only after every eligible tool in
a read has answered successfully. A completed read can still contain partial
logs. The preview preserves those warnings, omits session fingerprints and
never enters submissions or cloud sync. An interrupted refresh leaves the
previous display copy intact. With a changed selection, no matching copy,
a damaged file or a report above 100,000 rows or 32 MiB, BurnBoard falls
back to the selected tools’ available daily counters. Deleting a source’s
saved history clears the display copy and its pending refresh. Deleting
Codex history also clears that profile’s BurnBoard archive cache.

The manual checkbox does not schedule background reads. CLI operators can separately set `USAGE_HUB_LEAGUE_RETAIN=1` to enable periodic local checkpoints for supported, enabled sources. Background retention defaults to off. Unset this variable and restart the collector to stop future checkpoints. Neither local retention option enrolls you in rankings or enables cloud uploads. Review your cloud sync settings separately if you already sync saved history.

- A regular scan returns the previous and current UTC months. **Include all retained logs** also returns older saved dates. Run it once before removing old logs. A scan cannot recover records deleted before the first successful read.
- BurnBoard can stream Codex `.jsonl.zst` archives with [Node's native Zstandard reader](https://nodejs.org/api/zlib.html#zlibcreatezstddecompressoptions) on Node 22.15+, 23.8+ or newer major releases. No unpacked files are written. Unsupported or corrupt archives, decoded files over 2 GiB, records with an impossible token count and lines over 4 MB that may have carried usage make coverage partial. A line that long in a record that cannot hold usage, such as a pasted image or a tool's output, does not.
- Each source and log root has a separate checkpoint. Repeated scans keep the larger reading per UTC day, source, session fingerprint and model. Missing or reduced readings show **Saved** in History and block submission of the incomplete scan. Changed session identities or model attribution can still skew totals. To accept a downward correction, first check that original records still exist, delete the saved history for that source and rescan.
- Each write uses a temporary file, flush and atomic rename with a checksummed backup on the same disk. Two invalid copies fail closed. A checkpoint accepts up to 100,000 rows per source. Back up the directory privately for protection against disk failure.
- Uncheck retention to bypass saved data for the scan. Use **Clear view** on the Mac or **Clear displayed reports** on the web to clear the report and deselect the sources. BurnBoard remembers an empty selection. Select sources and choose **Delete saved history** to remove their checkpoints and backups for the current roots. To include an automatically discovered Codex home in a deletion, keep that home present and discovery enabled until the deletion finishes. This leaves original logs, downloaded boards, exports and previously shared scores alone.

## Local reconciliation

History offers **Inspect counters** when a discrepancy is present. For manual checks with local records loaded, use **Open source & data → Open offline diagnostics**. The built-in Codex check compares two counters on the same positive, deduplicated events. The main value uses cumulative deltas. The cross-check sums reported last turns, including cache and reasoning only once. Missing turn data stays outside both comparable totals. Coverage is the fraction of observed Codex tokens included. A net zero can still hide offsetting differences, so inspect individual dates and event counts. Shared source omissions can affect both counters.

BurnBoard includes archived Codex rollouts, and so does the dashboard's token estimate. If a rollout appears twice, the newest file wins, with plain files preferred on a tie, then active sessions. The Antigravity CLI reader separates reported thinking only when consistent with output. A counter reset, missing event or moved session can change a fresh scan. A difference is a diagnostic, never an adjustment to a score.

### Optional second engine

Dashboard is independent from [Tokscale](https://github.com/junhoyeo/tokscale). It neither bundles nor launches Tokscale. If you already use the official CLI, its [offline graph](https://github.com/junhoyeo/tokscale/blob/v4.26.1/docs/offline.md) is an optional independent comparison. An example for macOS with Codex only, tested using v4.26.1 and synthetic sessions, is below. Choose a new local output path.

```sh
TZ=UTC tokscale graph --offline --client codex --output report.json
```

Choose **Open graph JSON**. Keep the source file private as it may include metadata such as MCP server names. The reader checks v4 daily and overall totals against five exclusive token categories, then retains only dates, supported clients and counts in memory. Compare the same devices and UTC days. Local-calendar exports are compared by their recorded date. The supported IDs are `codex`, `claude`, `kimi` and `antigravity-cli`. Other sources are excluded. The report is limited to 20 MB and never merged into the dashboard, device exports, posts or cards. Clear it or close the view to discard it.

## Public data and local visualization

- Profiles compare recorded totals with the preceding equal-length UTC interval for up to 366 days. Missing dates leave gaps. An in-progress day can lower the current figure. Select a model or agent to inspect its trend and day details.
- Standings retain Token ranks when filtered or sorted by estimated cost or participant count. Percentages exclude local trial entries. Bars scale to the largest visible value. Cached standings remember the current search, page and nearby view when leaving a profile.
- **Model matrix** sorts capabilities, offer counts and comparable per-provider prices. Benchmark cells show the highest listed run and open the underlying model details. Missing values stay blank or display a dash.
- **3D** renders daily columns from the UTC calendar. Drag to rotate, select a column for details or use left/right and Return. The **Challenge card** is a local PNG preview with totals, dates, relative activity and the selected public handle. It excludes avatars, local handles and device IDs.
- The [Tokscale terms](https://tokscale.ai/terms) and [privacy policy](https://tokscale.ai/privacy) describe opt-in submissions and public profile visibility. Code and content licenses do not establish a blanket right to republish user profiles or photos. No user directory is bundled. New daily snapshots keep handles beyond the former ten-name limit without additional pagination. The compact standings poster still uses ten.
- **Load GitHub avatars** is off initially. It requests only visible, cached numeric GitHub avatar references via the local reader, without credentials, cookies or redirects. GitHub sees the IP and requested IDs. Portraits stay in memory for this window. Hiding them stops new loads. An opened profile shows its portrait under the same switch and initials otherwise. Remote URLs from the board are never followed directly.

## Profiles and local comparisons

- **Compare with me** shows public and local UTC totals, timestamps and shared days. The default chart normalizes each line to its own peak. Switch to Tokens for a shared scale. Point at a date or use the arrow keys to inspect both sides. Missing days break the line. The ratio uses all observed days in the period, including days covered by only one side.
- **Near me** uses cached scores, including accounts whose names were not cached. Search covers cached names only. The trial row preserves public positions. A public profile can be newer than the board, so its observed total can differ from its ranking score.
- **History** filters whole days by date, model or tool. Public costs and message counts are shown where available. Model catalog filters cover reasoning, tool calling and open weights.

- The profile header shows the selected period, observed tokens, active days, longest streak and peak. A trial rank appears only when a complete matching snapshot exists. Public positions reflect the originating board. Profile totals can be newer. Changing the period does not transfer a rank from another period.
- Choose **Compare with me** after reading a public profile. Both sides use the same inclusive UTC bounds. Comparison runs locally and does not submit either report. Session and device identifiers never enter the charts. For public accounts, only fields available in the requested profile are shown. Profile sessions refer to lifetime activity.
- Use **2D** or **3D** on the calendar and select a day for details. Long selections show the most recent year on the calendar. History retains the selected range. Trends offer daily values and 7 or 30 day averages over observed days. Charts group smaller series under Others. Cost controls appear for records with price data.
- The five token categories are disjoint. Public reasoning is its own category. Where local output includes a known reasoning count, subtract it from displayed output once. Missing reasoning cannot be inferred. Inconsistent splits are hidden. Totals include cache.
- **Devices** groups local data and each separately imported BurnBoard report. Use one export per device. Duplicate session, day, source and model entries count only the larger total. Imported labels are local placeholders, not stable hardware identities. On Mac, scan local logs before importing. A fresh scan replaces the displayed report.
- **Achievements** uses the current period. Select a badge to see its goal and unlock date or progress. Drag the line art to rotate it in 3D, or focus it and use the arrow keys. Press Home to restore the starting angle. Locked badges show the same curves in gray. Titan requires 10 billion observed tokens.
- **Share card** previews a local PNG with the selected total, a [title](#titles), the three most used models, badges and active days, in the language of the page. No automatic sharing occurs. Check the image before sending it.

## Titles

A share card of your own usage prints a title: one dry remark on how the period was worked, with the figures behind it. It is worked out on this device from the counters alone, and volume never earns one, apart from the first two. The share dialog offers every title the period has earned and **No title**. A public profile gets none.

The rules are checked in this order, and the first that holds is printed. *Active* means a UTC day with tokens. The *span* is the days of the period so far; today counts once it has a record. A period under 7 days has no title.

| Title | 称号 | Rule |
| --- | --- | --- |
| Hello, World | 打了个招呼 | Under 10,000 tokens |
| Hand-Rolled | 古法编程 | Under 1 million tokens |
| Under New Management | 换主力了 | Span of 14 days or more. One tool has 60% of the first half, another 60% of the second. Each half has 3 active days and 15% of the tokens |
| Unexplained Absence | 断线重连 | Span of 21 days or more, with 10 days in a row without a record between active days |
| Scaled Up | 加更 | Twice the tokens of the same number of days before, or more |
| Touching Grass | 大睡特睡 | Half the tokens of the same number of days before, or fewer |
| Deadline-Driven | DDL 驱动 | A finished calendar month with half its tokens in the last 7 days |
| Big-Bang Release | 一波流 | One day has 40% |
| Early Promise | 高开低走 | The first 7 days have half, the last 7 a tenth or less |
| No Diff | 不吃压力 | Within 5% of the same number of days before |
| Middle Manager | 带团队了 | 3 tools or more with 10% each |
| Dual Boot | 双持 | The second tool has 35% |
| Round-Robin | 负载均衡 | 4 models or more with 5% each, none above half |
| Vendor Lock-In | 全家桶 | One maker has 95%, over 3 models or more |
| Rare Sighting | 偶现 | Active on a quarter of the days or fewer |
| The Regular | 日更 | Active on 90% of the days |
| Straight to Prod | 直接全量 | A model new in the period has 60% of the tokens since its first day |
| Canary Release | 灰度发布 | A model new in the period has 5% to 30% since then, and the main model stayed |
| Overthinker | 已深度思考 | 60% of the output is reasoning, for tools that report it |
| The Re-reader | 缓存友好型 | 97% are cache reads |
| Bus Factor: 1 | 单点故障 | One model has 95% |
| Suspiciously Normal | 纯过日子人 | None of the above |
| p50 | 中位数本人 | Offered, never printed unasked: within 10% of the published weekly median |
| Half a Length | 半个身位 | Offered, never printed unasked: under a day of your own usage from the next place in a circle opened in this window |

Titles about the trend or the days need a span of 14 days or more, Early Promise 21, and all of them enough active days and tokens to mean something. [`titles.mjs`](../collector/league/titles.mjs) holds the exact conditions. The thresholds are judgement, not measurement, and they know only the tools you chose to read.

- Missing logs would fake most titles, so a period needs its logs in full, and a comparison with the days before needs those too. Claude Code deletes transcripts after 30 days by default. A read is therefore trusted for the last 30 days of Claude Code, and further back only with [local history](#local-history) that has been read at least that often. Without that, or with unreadable files, only The Regular can be earned: missing logs only hide active days.
- "New" means new in these logs. The page does not know release dates.
- **Ahead of half** compares the period, as a weekly average, with the one figure that Jellyfish prints: "The median developer consumed 61M tokens per week in November" ([AI Engineering Trends](https://jellyfish.co/ai-engineering-trends/), December 2026). It appears only above that median, for periods of 7 to 62 days that end between November 2026 and January 2027. It is an estimate against other people's tools, not a rank.

## Global board

The **Global board** tab of the report page combines three public leaderboards for the current UTC month: [Tokscale](https://tokscale.ai/leaderboard), [Viberank](https://www.viberank.app/) and [clawdboard](https://clawdboard.ai/). It shows where your local total would stand among the people on them. It is not every AI user, and the place is a local estimate, not an official one. Today and last month compare with Tokscale only.

- **Consent.** A first question names all three sites. If you agreed to Tokscale in an earlier version, you are asked once about the two others, and a no keeps Tokscale working. No site is asked before the yes that names it. Under **Download settings** you can add or remove Viberank and clawdboard, or pause everything. Removing them deletes their rows and the handle you marked; pausing deletes all standings.
- **Requests.** The collector on your computer asks each site itself, once a day. A site that fails is asked again after an hour, one that refuses after a day. No server of this project relays or keeps the rows. The requests are `GET https://www.viberank.app/api/v2/board` (this month, ranked entries, 200 a page) and `GET https://clawdboard.ai/api/leaderboard` (this month, the first 50). They carry no totals, handle or cookies. Each site sees your IP address.
- **One entry per handle.** Equal handles, ignoring case, count as one person with the highest of the totals. Totals are never added together. Entries without tokens and those that Viberank has under review are left out, and so is a handle that is not made of letters, digits, `-` and `_`.
- **Place.** One plus the number of higher totals. Ties share a place, and the field counts your local entry. "Ahead of" is the share of the other entries with a lower total, rounded down.
- **Source filter.** It keeps the entries found on one site and places you among them. An entry on two sites shows its higher total under both.
- **This is me.** If you are on one of the boards already, find your handle and mark it. While your local total is in, that row is left out, so you count once. The mark is stored on this computer only and can be undone.
- **When something is missing.** A site that fails does not affect the others: the page names it and says that the board is incomplete. A copy from earlier in the same month stays, with its time. clawdboard returns 50 rows at most. If the last of them has tokens, there may be more people, and the place reads "at best".
- **Months.** Viberank uses the UTC month, and an answer from before the month began is refused. clawdboard's answer does not name its month. Its [published code](https://github.com/jim540/clawdboard/blob/main/src/lib/db/date-filter.ts) takes the first of the month from the database's own date and sets no time zone, which is UTC by default in PostgreSQL. An answer with more active days than the UTC month has had is refused. Its command-line tool files Claude Code usage under the user's local day, so a few hours at either end of a month can fall in the neighboring one.
- **On the Mac.** Open **BurnBoard**, then **Cards & settings** and **This month**. It shows the first ten and two rows on either side of you. Mark your handle under **Already on one of these boards?** or by right-clicking a row.
- **Pictures and history.** The saved PNG and the challenge card name the Global board. Its place history is separate from the Tokscale one, because the fields differ. A challenge card needs all three sites, the filter on **All** and a board that is not cut off.

The three sites, the switch and the mark are part of `POST /league/tokscale/status`, in `world`. The actions `world-on`, `world-off` and `me` change them, the last with a body of `{"name":"handle"}` or `{"name":null}`. `world-on` has no effect while Tokscale is off.

## Tokscale public standings

**Leaderboards** and the [Global board](#global-board) ask whether to download public standings once a day. The question in **Leaderboards** covers Tokscale only. Nothing is fetched until you agree, and a no is remembered. Use **Download settings** to pause or resume for all clients using this collector. An existing pause is respected across launches. Hiding the module does not change the shared collector’s download preference. Community participation and provider settings are independent.

- The collector fetches [public Tokscale scores](https://tokscale.ai/leaderboard) on activation and every 24 hours while running. Missed updates run on startup. Manual refresh has a two-minute cooldown. Failed updates retry after an hour. A previous verified snapshot may remain visible with its timestamp. After a UTC rollover, a new day or month has no board until the next refresh; **Leaderboards** then offers **Refresh public standings**. An open League view asks the collector for newer standings about once a minute, and every two seconds while a download runs, so a finished download appears without reopening the view.
- The collector pages through the [leaderboard endpoint](https://github.com/junhoyeo/tokscale/blob/main/packages/frontend/src/app/api/leaderboard/route.ts) for today (UTC date range), this month and last month, sorted by tokens. Requests send only public filters and pagination. Tokscale sees the connection IP. No cookies, account identifiers, scores or logs are sent. The downloader rejects incomplete or inconsistent pages and boards over 20,000 entries.
- With downloads enabled, selecting **This week** in the Tokscale user list automatically reads every public page for Monday UTC through today. On Monday a matching daily snapshot can serve both periods. The view keeps one verified week in memory and reuses it for 15 minutes. A change in totals, duplicate names or inconsistent ordering between pages triggers one restart. Only a complete snapshot offers a trial rank, **Near me**, search and sorting across the whole list. If a refresh fails, the last verified snapshot for the same dates may remain visible. Pausing downloads clears this cache.
- Selecting a public handle requests that user’s public profile and device list from Tokscale. Tokscale sees your IP and the selected handle. BurnBoard filters the returned daily history locally and holds it in memory for this window. The public profile can be newer than the standings. Both requests keep your local usage and credentials private.
- The local cache at `~/.usage-hub/league-tokscale.json` stores the switch, timestamps, public scores, available cost estimates, all returned public handles and numeric GitHub avatar references. For the Global board it also holds that board's switch, the handles and totals of Viberank and clawdboard, and the handle you marked. Pausing cancels downloads and clears the scores and handles. No automatic log scan or submission occurs. Refresh selected logs separately.
- **Insert my total locally** compares observed tokens including cache against the selected snapshot. Rank is one plus the number of higher scores. Ties share a place. The denominator includes the local entry. This is a hypothetical extra entry even if you already participate on Tokscale. Coverage and reporting times vary. It is neither a global rank nor an official submission.
- With no positive local count or a sample selected, only public scores appear. The exported PNG includes public handles and, if inserted, your local result. Review it before sharing.

## Seasons, badges and invitations

Use the Global board or the Tokscale comparison with a positive local report, or review and confirm an entry on the default **Community** overall board. After 20 entries, a matching personal community result unlocks a community challenge card. Distribution-only estimates, sample reports, custom operators and budget groups do not issue official League badges.

- Daily and monthly UTC periods are separate seasons. Each client records only the observed place, field size, previous distinct place, best place and highest medal per season. The change compares distinct places within the same season. Best is the lowest observed rank number up to the displayed season, even if field sizes differ. These are snapshots, not final results.
- Shared places use the last position in the tie for eligibility. A tie across positions five and six in a field of 100 earns Top 10%, not Top 5%. The card shows the current tier. History keeps the best observed badge, even if the field changes.
- Global board, Tokscale and confirmed community standings each have separate history. Records stay in browser storage or Mac preferences for up to 90 daily and 24 monthly seasons per board. Expand History and clear the selected series to remove it. Removing a public entry and clearing a local history are independent.
- On Mac choose **Preview challenge card**. On the web the preview appears under the corresponding rank. Export a 1200 × 1500 PNG or share the invitation text. Both show the period, rank and field size. No token count, device, account, username or referral code is embedded. Rank and period may still be recognizable.
- The QR and invitation link point to the [installation guide](https://github.com/0xBigotry7/burnrings#quick-start). Friends install BurnRings, choose log sources and read local counters. Installation never enrolls them. They can compare locally or separately confirm a community entry for the same period. The QR is not a private room, a score receipt or an automatic submission.

## Web controls

1. Open the dashboard report or try a watermarked sample. On first use, BurnBoard selects enabled tools with local session files, supported database records or retained daily counts. **Add source** lets you include another supported reader. Upgrades keep explicit exclusions. The old defaults alone do not count as evidence of use. You can narrow this selection or deselect all sources. A selected source combines counters from its local accounts and deduplicates matching sessions. The scan reads log files locally without launching a model CLI or querying providers. Dashboard refreshes use separate source settings.
2. Choose today, month to date or the last calendar month, in UTC. Re-scan to pick up new activity. A date without observations has no score. Tokens reflect the selected logs, which may not cover all activity.
3. For multiple devices, export **Devices → Export this device** on each secondary device and import those files on one primary device. Only the local scan is exported. Imported reports stay in the current tab. Keep these private files off public channels.
4. In **Card detail**, choose **Token mix**, **API equivalent** or **Industry reference**. Preview the result in portrait (1080 × 1440), square (1080 × 1080) or wide (1600 × 900). Copy, save or share the PNG. The Mac **Share card** dialog offers the same optional **API equivalent** toggle. Monetary values start hidden. An eligible card can show the estimated API cost in USD and the net cache savings or extra cache cost. The monthly fee and payback multiple stay off the card. Inspect the preview before sharing.
5. Participation is optional. The default service is [BurnBoard](https://burnboard.burnrings.com/), whose data comes from `https://api.burnrings.com`. The manual report page shows the score inline and sends it once when you press **Submit**. On the web you can also choose a trusted operator’s HTTPS origin. Use **Community** to view results or review a single submission. Daily and monthly entries are separate. Choose the budget group manually, independently of the exact local fee. Submit updates from the same browser profile and collector origin.

## What is counted

Codex uses cumulative token deltas with the existing replay and counter-reset handling. The raw total already includes cached input and reasoning output. Claude Code sums input, cache creation, cache reads and output from deduplicated assistant messages. An input or reasoning component already included in a counter is never added again. **Excl. reads** keeps newly written cache tokens. If the split is unavailable, the raw total remains usable. Quota percentages, account balances and estimated plan capacities do not qualify.

The collector reads JSONL and SQLite logs locally. The board groups counts by UTC date, source, published model and a day-scoped session fingerprint. It combines accounts without naming them. Device exports contain the same counters. Private model aliases are grouped as **Other**. Raw session IDs, prompts, machine names and file paths stay out of the report. Fingerprints used for deduplication can still be linkable. Merging keeps the largest count for each matching bucket. Renamed or divergent logs can skew totals. The client blocks submission for scans flagged incomplete. Missing files or activity outside the recorded logs can go undetected.

Cards use the activity by day and model to draw the aurora. Ice starts at one observed token, Aurora at 100 million, Solar at one billion and Titan at ten billion. BurnBoard tracks 37 local achievements and eight usage levels. Cards show up to six badges, prioritizing the rarest unlocked achievements and filling any remaining slots from a fixed set of six badges. Levels and badges cover the selected period and are independent of community budget groups.

### Additional local sources

- The local picker requests tool IDs from `POST /league/discover` on the collector. It looks for nonempty files matching known session paths, checks supported database tables and validates saved counters. It skips linked folders and bounds the directory search. A matching file can still contain no billable activity. If detection misses an unusual layout, add the supported tool and configure its log location where available.
- ZCode v2 uses completed usage records from `model_usage` in `~/.zcode/cli/db/db.sqlite`. BurnBoard opens it read-only. Recent changes may appear after ZCode checkpoints the database. This local reader is independent of the Z.AI quota connection. It does not import older ZCode transcripts or extend the device sync protocol.
- Grok Build uses the finished turns recorded in `~/.grok/sessions/*/*/usage.json` and, for its agent host, `~/.grok/agent-host/sessions/*/usage.json`, or in the same places under `GROK_HOME` when that is set. Input already includes the cache, and output includes reasoning. Subagent sessions are skipped because Grok adds their usage to the session that started them. Turns copied into a forked session count once. Cloud Sync includes them once the service accepts this source.
- MiniMax Code uses `local_runtime_token_usage` in `~/.minimax/v2/sqlite/runtime-state.sqlite`, or in the same place under `MINIMAX_DATA_DIR` when that is set. BurnBoard opens it read-only and skips the raw provider data. Input excludes the cache, which has its own counters. Output includes reasoning. While MiniMax Code runs, its latest replies can still be in the write-ahead log. The scan is then marked incomplete until SQLite writes them to the database. This local reader does not extend the device sync protocol.
- OpenCode, historical Gemini CLI sessions, Qwen Code and Command Code use the [local CLI log parsers](../collector/cli-log-parsers.mjs). Select **OpenCode** for local logs. OpenCode Go is a separate quota provider; replies it paid for are listed under OpenCode here.

- Kimi Code reads only `usage.record` events under `~/.kimi-code/sessions/**/wire.jsonl`, or in the same place under `KIMI_CODE_HOME` when that is set. The total adds other input, cache reads, cache writes and output. Context snapshots do not count as new calls.
- Antigravity CLI reads `~/.gemini/antigravity-cli/conversations/*.db` in immutable read-only mode where available. On older runtimes without SQLite URI support, only rollback-journal files are opened read-only. Skipped WAL files mark the scan incomplete. It associates generation counters with timestamps via metadata or generation steps. Repeated response IDs count once. Output already includes reasoning when available. Uncheckpointed changes may be missing until a later scan. The local protobuf schema is version-dependent.
- Model labels use a restricted set of recognized names. A provider, `[1m]`, a date or an effort around a name from the price list is taken off first. Unknown labels roll into **Other**. Models without an exact price still contribute to the raw token score. Grouping by source or model uses the same underlying counts.
- No remote discovery, device addresses, account mapping or subscription assumptions are required. Community submissions still contain only the UTC period, rounded total and optional budget group. Source and model breakdowns stay local.

### Published references

- [Jellyfish, AI Engineering Trends](https://jellyfish.co/ai-engineering-trends/), December 2026 edition, covers 308K engineers at more than 1,300 companies. It sums the tokens that Claude Code, Cursor, Codex and GitHub Copilot CLI report for each developer each week, and writes: "The median developer consumed 61M tokens per week in November". The report page compares a month as its weekly average: the total divided by the days of the month, or by the days so far in a month in progress, times seven. It states no percentile.
- [Viberank, State of AI Coding Spend 2026](https://www.viberank.app/blog/state-of-ai-coding-2026) reports 29,230 coding days from 792 volunteer developers. Daily API-equivalent median and P90 were $29 and $215. An unfinished day can be compared only as a running total with full price coverage.
- [Tokscale methodology](https://tokscale.ai/methodology) describes self-selection and the effect of cached context. Voluntary public profiles and cumulative totals are not pooled with company samples.

These are historical anchors. Differences in tools, periods, prices and sampling make population percentiles or global headcounts unjustified. Neither high usage nor a high list-price ratio establishes productivity or savings.

### Valuation

The report, share cards and collector use the same [offline price table and cache arithmetic](../collector/league/pricing-core.mjs). [BurnBoard’s public model rules](../collector/league/stats.mjs) limit which names may be exported. **Method → Price sheet** lists the supported rates in USD per million tokens. The estimate applies standard short-context rates to aggregated counters, including the reference cache-write duration where known. Discounts, long-context premiums, different cache durations and tool charges can change actual bills.

API equivalent is the sum of each token count multiplied by its rate, divided by one million. New input, cache reads, cache writes and output each count once. Net cache savings subtract write surcharges from the discount on reads. Unknown rates and missing splits reduce the reported coverage. The value option appears on your own share card only when the selected report is complete and every token is priced. The report page’s manual multiple divides that estimate by the monthly fee you enter for a UTC month.

The main dashboard’s **Plan payback** uses a separate local calendar month. It reads the current month’s available logs from enabled local sources and compares their observed API value with the full monthly price of matched subscriptions. Both amounts and the multiple use the same providers. The cost API lists unmatched providers under `excludedProviders` and incomplete or partially priced scans under `incompleteProviders`. Weekly quotas, device imports and public estimates do not fill gaps. The collector reuses the local result for up to five minutes and checks for changed settings and token counts. Monthly exports use the same dated local records. Older logs that have already been deleted may be missing.

## Two modes

**Join the community ranking** starts off. Opening the community panel makes no requests to the BurnBoard service. On Mac-managed installations, check **Sync & Privacy** before using the board. Cloud account sync, automatic public ranking and [circle updates](#circles-and-open-league) have separate controls.

- **Read only** requires an explicit lookup. Only the UTC period and group are queried, without a score, cookie or participation credential. The service returns cumulative counts at coarse 1/2/5 thresholds. Adjacent intervals are combined until each contains at least five entries. The client compares its rounded score locally and displays a range of entries strictly below it. Broad or suppressed ranges never become point estimates or global ranks.
- **Join the community ranking** loads standings immediately and on subsequent visits. The submission control shows the selected period and rounded score inline. One click sends a score. Opening a report alone never submits a score to the anonymous community board. Account-linked automatic publication is a separate setting in Cloud Sync. A pseudonymous credential is stored per web origin or in local Mac preferences. Use only one client. Switching off cancels pending requests and returns to read-only lookups. Mac users can share a confirmed rank, period and board size via the system share sheet without sharing token totals. Use Withdraw first to remove existing submissions. The server cannot verify one person per credential or prove the reported usage. Groups and changing distributions can still reveal information.

## Optional community service

The reference Worker in `league/` is deployed separately with its own dedicated D1 database. Running or deploying Dashboard does not provision a public leaderboard. For a new operator, copy the example config into a private file beside it, use a **dedicated** database binding and rate-limit namespace, and keep IDs out of version control. The following commands are for operators choosing to publish their own server.

```sh
cp league/wrangler.example.jsonc league/wrangler.local.jsonc
npx wrangler d1 create ai-usage-league
# Fill the private config with the returned database ID.
npx wrangler d1 execute LEAGUE --config league/wrangler.local.jsonc --remote --file=league/schema.sql
npx wrangler d1 execute LEAGUE --config league/wrangler.local.jsonc --remote --file=league/circles.sql
npx wrangler deploy --config league/wrangler.local.jsonc
```

Run the two `execute` lines again after an update: both files only add what is missing. The server field in the standalone report’s Community tab moves the community standings only. Circles and Open League always use the reference service, so a Worker of your own is never asked for them. Its database still needs `circles.sql`, because the daily cleanup goes through both sets of tables.

Enter the deployed HTTPS origin without a path. The Worker accepts loopback browser origins. Each submission carries only UTC period, total rounded down to thousands and an optional budget group (Private means overall only). The browser sends a random 256-bit bearer credential for updates and deletion. D1 stores a one-way digest, period, integer thousands and tier. Exact fees, individual models, component totals, geography, session fingerprints and account data are excluded. Use the same server to compare users. Operators should disable request logging, protect the database, publish a privacy notice and provide abuse reporting before inviting participants. Edge infrastructure processes IPs for rate limiting. Server operators and other observers could correlate distinctive scores. This is pseudonymous participation.

Names on Open League and in **Groups** are chosen by whoever joins, and nobody reviews them. The service refuses a new nickname or circle name that holds a word from the table `league_words`, also when it is written with separators, look-alike letters or digits. The table starts empty and its content is not published. Enter each spelling you want to stop, such as simplified and traditional Chinese. With `whole` set to 1 a Latin word counts only when it stands by itself, which keeps names that merely contain it. A change applies within five minutes, and names already in use stay:

```sh
npx wrangler d1 execute LEAGUE --config league/wrangler.local.jsonc --remote --command "INSERT OR REPLACE INTO league_words(word,whole) VALUES('THE WORD',0)"
```

To take a name down after a report, the operator deletes it in the database; its scores go with it:

```sh
# An alias on Open League (write an apostrophe in the alias twice)
npx wrangler d1 execute LEAGUE --config league/wrangler.local.jsonc --remote --command "DELETE FROM league_members WHERE room='open' AND alias='THE ALIAS'"
# A listed circle, out of Groups only (find its id with SELECT id, title FROM league_rooms WHERE listed=1)
npx wrangler d1 execute LEAGUE --config league/wrangler.local.jsonc --remote --command "UPDATE league_rooms SET listed=0 WHERE id='THE ID'"
```

The rate limit counts requests per IPv4 address or IPv6 /64 network. Nothing else limits how many keys one person makes.

One entry per credential and period is replaced on resubmission. A budget score also counts toward the overall board. The service only releases results for groups of at least 20. Only the submitting credential can retrieve its exact place. No individual leader scores are listed. Equal scores share competition rank. Top percentage uses the last tied position divided by group size, rounded up. Results are self-reported browser entries. Rate limits and input validation cannot prevent forged logs, multiple identities or inference from repeated queries. There is no proof of individual identity or entitlement. Do not use for prizes or employee evaluation.

**Withdraw** removes all entries for the stored credential on that origin. On the web it is offered whenever this browser holds a credential for the server shown, also while **Join the community ranking** is off. Do it before clearing site data. Without the credential the operator cannot associate you with a score. Daily cleanup removes periods older than the month containing the 62-day cutoff. This retains approximately 62–93 days of period data, subject to platform backup policies. These retention rules apply to the anonymous community service. [Circles](#circles-and-open-league) have their own update and retention rules.
