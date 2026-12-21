# AI Usage League

Open **League** on the web dashboard or **AI Usage League** in the macOS sidebar. The Mac sidebar opens a native SwiftUI page. Choose sources and click **Read selected logs** to see local totals, switch between source and model rankings, and save a 1200 × 1500 PNG. Community submissions start off on both clients. Mac offers read-only comparisons or one-at-a-time pseudonymous submissions to the overall community board. Scan commands go only to the local collector. The web interface at `http://127.0.0.1:4317/league/` also offers multi-device import, references and opt-in community standings. A remote dashboard does not provide access to the remote host’s logs.

![Three sample cards for raw tokens, API value and industry reference](images/league-cards.png)

*Watermarked synthetic reports. These scores cannot enter standings.*

## Explore League

Open **Explore League** after reading the desired sources. On Mac it stays in an embedded WebKit sheet. On the web it opens a local dialog. Only date, model bucket, source and totals enter the view. Samples and session keys stay out. The default scan covers this and last month. **Include all retained logs** removes the time cutoff for a manual local scan, subject to existing parser and report size limits. Imports now retain older rows. An observed first date does not prove full historical coverage.

- **Tracker** uses UTC days with inclusive bounds. Calendar weeks start Monday. Rolling windows include today. All time means available history. Empty dates are not counted as zero. Hover over the chart for individual dates.
- **Leaderboards** separates cached Tokscale human standings, personal model and agent totals, and Open League submissions. Only the existing three public snapshots are used, with no scraping, user-profile requests or reconstruction from unrelated ranks. A snapshot is required for a Tokscale comparison. Open League works for exact periods. One day uses YYYY-MM-DD, a calendar month uses YYYY-MM, other ranges use both dates and all time uses all. A custom span is a separate competition from the monthly preset. Entries for different windows are never summed. Local trial ranks add a hypothetical extra entry, even for participants.
- **Models** compares up to three models. Prices are provider list prices per million tokens, not bills. Null prices are unknown. Benchmark variants, dates and sources remain separate. Select a model and choose Add to comparison. **Capital** separates deals, organizations, reported financial figures and SEC expenditure periods. Do not sum commitments, securities and actual spending as a single total.
- **Sources & licenses** shows the revision, source terms and changes. The catalog is a static, normalized snapshot from [Tokscale](https://github.com/junhoyeo/tokscale/tree/fa4556adde26cad9631d6f888556d4ff27306977/packages/frontend/src/content), Epoch AI and LMArena under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), plus models.dev under MIT. See [data notices](../collector/league/atlas/DATA-NOTICES.txt) and the [QR generator notice](../collector/league/atlas/QR-NOTICE.txt). No Tokscale frontend code, Terminal-Bench dataset, upstream accounts or submissions are bundled. Weekly CI builds a review artifact only, never publishes it or pushes to main. To update a release, review the data terms and run `node scripts/league-data.mjs /path/to/tokscale/packages/frontend/src/content FULL_COMMIT_SHA` and review the diff. Changed notice text stops the importer.

### Circles and Open League

These optional pseudonymous boards use the reference service and a key per board in local storage. They do not enroll users in the existing anonymous service. Avoid real names. Sharing a device or browser profile shares credentials. Keys cannot be recovered. Keep the same client and origin until leaving. Visiting the catalog does not query the service. An explicit public read sends only the period and normal connection metadata, including IP.

1. Create a circle, choose a nickname and leave public listing off for a private board. If enabled at creation, Groups shows the circle name and combined score at three contributors. The owner can list members, remove them, rotate or revoke invitations, or dissolve the circle. Invitations have a maximum lifetime of 30 days and a use limit. Links use fragments, which browsers do not send to the landing page. The code is a bearer secret. Only send it to invitees. Revoking a link does not remove existing members.
2. Open an invite, install the app, and paste the code in **Circles → Join by invitation**. Preview the listing policy before joining. The service stores aliases and digests of keys. No token total is sent by joining. Open League membership is separate from every private circle.
3. Choose the same UTC window. Review exactly one report and confirm its destination. Each client can replace one rounded score per board and window. Three scores unlock circle ranks for members. Twenty unlock public aliases and totals on Open League. Model and agent breakdowns are off by default and only used in aggregate charts. Small groups and differences between snapshots can identify people. These are voluntary, self-reported figures. There is no global population estimate.
4. A challenge card contains rank and installation QR, not an invitation. Withdraw one score, or leave to remove all results in that room. Owners can dissolve instead. Membership remains until removal, departure or dissolution. Scores expire after 90 days. The separate distribution service retains its original policy.

## Tokscale public standings

Opening League on Mac or the Tokscale tab on the web starts daily public downloads. The collector does not start them on a fresh install until this first view. Use **Download settings** to pause or resume for all clients using this collector. An existing pause is respected across launches. Community participation and provider settings are independent.

- The collector fetches [public Tokscale scores](https://tokscale.ai/leaderboard) on activation and every 24 hours while running. Missed updates run on startup. Manual refresh has a two-minute cooldown. Failed updates retry after an hour. A previous verified snapshot may remain visible with its timestamp. After a UTC rollover, a new day can be empty until the next refresh.
- The collector pages through the [leaderboard endpoint](https://github.com/junhoyeo/tokscale/blob/main/packages/frontend/src/app/api/leaderboard/route.ts) for today (UTC date range), this month and last month, sorted by tokens. Requests send only public filters and pagination. Tokscale sees the connection IP. No cookies, account identifiers, scores or logs are sent. The downloader rejects incomplete or inconsistent pages and boards over 20,000 entries.
- The local cache at `~/.usage-hub/league-tokscale.json` stores the switch, timestamps, public scores and first ten public handles. Pausing cancels downloads and clears the scores and handles. No automatic log scan or submission occurs. Refresh selected logs separately.
- **Insert my total locally** compares observed tokens including cache against the selected snapshot. Rank is one plus the number of higher scores. Ties share a place. The denominator includes the local entry. This is a hypothetical extra entry even if you already participate on Tokscale. Coverage and reporting times vary. It is neither a global rank nor an official submission.
- With no positive local count or a sample selected, only public scores appear. The exported PNG includes public handles and, if inserted, your local result. Review it before sharing.

## Seasons, badges and invitations

Use the Tokscale comparison with a positive local report, or review and confirm an entry on the default **Community** overall board. After 20 entries, a matching personal community result unlocks a community challenge card. Distribution-only estimates, sample reports, custom operators and budget groups do not issue official League badges.

- Daily and monthly UTC periods are separate seasons. Each client records only the observed place, field size, previous distinct place, best place and highest medal per season. The change compares distinct places within the same season. Best is the lowest observed rank number up to the displayed season, even if field sizes differ. These are snapshots, not final results.
- Shared places use the last position in the tie for eligibility. A tie across positions five and six in a field of 100 earns Top 10%, not Top 5%. The card shows the current tier. History keeps the best observed badge, even if the field changes.
- Local trial standings and confirmed community standings have separate history. Records stay in browser storage or Mac preferences for up to 90 daily and 24 monthly seasons per board. Expand History and clear the selected series to remove it. Removing a public entry and clearing a local history are independent.
- On Mac choose **Preview challenge card**. On the web the preview appears under the corresponding rank. Export a 1200 × 1500 PNG or share the invitation text. Both show the period, rank and field size. No token count, device, account, username or referral code is embedded. Rank and period may still be recognizable.
- The QR and invitation link point to the [installation guide](https://github.com/0xBigotry7/ai-usage-dashboard#quick-start). Friends install AI Usage Dashboard, choose log sources and read local counters. Installation never enrolls them. They can compare locally or separately confirm a community entry for the same period. The QR is not a private room, a score receipt or an automatic submission.

## Web controls

1. Try a watermarked sample, or click **Read local logs** and select any combination of Codex, Claude Code, Kimi Code and Antigravity CLI. All four start unchecked. League never runs a model CLI, invokes a provider, reads OAuth credentials or starts the normal refresh pipeline. The existing Dashboard collectors have their own independent settings.
2. Choose today, month to date or the last calendar month, in UTC. Re-scan to pick up new activity. A date without observations has no score. Tokens reflect the selected logs, which may not cover all activity.
3. For multiple devices, export **Devices → Export this device** on each secondary device and import those files on one primary device. Only the local scan is exported. Imported reports stay in the current tab. Keep these private files off public channels.
4. Choose card detail. Colors follow the selected period automatically. The artwork varies with token mix and volume. Ice starts at one observed token, Aurora at 100 million and Solar at one billion, including cache. Six badges recognize a million tokens, three named models, three sources, a hundred million in one day, seven consecutive active days and ten billion tokens. Levels and badges are calculated within the selected period from observed records. They are local achievements, independent of the community budget band. The 1200 × 1500 PNG is generated on the device. The share button uses the OS share sheet, clipboard or download. Only share a preview you are comfortable making public. The optional value card may reveal a fee through its ratio.
5. Participation is optional. The default service is [AI Usage League](https://league-api.sailinglabs.ai/) at `https://league-api.sailinglabs.ai`. No automatic submission, tracking pixel or external font is used. On the web you can also choose a trusted operator’s HTTPS origin. Use **Community** to view results or review a single submission. Daily and monthly entries are separate. Choose the budget group manually, independently of the exact local fee. Submit updates from the same browser profile and collector origin.

## What is counted

Codex uses cumulative token deltas with the existing replay and counter-reset handling. The raw total already includes cached input and reasoning output. Claude Code sums input, cache creation, cache reads and output from deduplicated assistant messages. An input or reasoning component already included in a counter is never added again. **Excl. reads** keeps newly written cache tokens. If the split is unavailable, the raw total remains usable. Quota percentages, account balances and estimated plan capacities do not qualify.

League requests a longer lookback only for an explicit scan. The collector reads JSONL and SQLite locally and returns counters by UTC day, source, known model bucket and a day-scoped session fingerprint. A file contains these same fields, with unsupported models grouped as other. No raw session IDs, prompts, machine names or file paths are included. Fingerprints are for local deduplication and can be linkable. Merging retains the largest total per matching bucket. This prevents mirrored files and repeated imports from summing twice. Renamed or divergent logs can still overcount or undercount. Scans flagged incomplete are ineligible for submission. Missing files or external activity cannot always be detected.

### Additional local sources

- Kimi Code reads only `usage.record` events under `~/.kimi-code/sessions/**/wire.jsonl`. The total adds other input, cache reads, cache writes and output. Context snapshots do not count as new calls.
- Antigravity CLI reads `~/.gemini/antigravity-cli/conversations/*.db` in immutable read-only mode where available. On older runtimes without SQLite URI support, only rollback-journal files are opened read-only. Skipped WAL files mark the scan incomplete. It associates generation counters with timestamps via metadata or generation steps. Repeated response IDs count once. Output already includes reasoning when available. Uncheckpointed changes may be missing until a later scan. The local protobuf schema is version-dependent.
- Model labels use a restricted set of recognized names. Unknown labels roll into **Other**. Models without an exact price still contribute to the raw token score. Grouping by source or model uses the same underlying counts.
- No remote discovery, device addresses, account mapping or subscription assumptions are required. Community submissions still contain only the UTC period, rounded total and optional band. Source and model breakdowns stay local.

### Published references

- [Jellyfish, Q1 2026](https://jellyfish.co/blog/is-tokenmaxxing-cost-effective-new-data-from-jellyfish-explains/) studied 12,000 developers across 200 companies. It reports roughly 51 million monthly coding tokens at the median and 380 million at P90. The monthly comparison includes cache. A month in progress is never projected forward.
- [Viberank, State of AI Coding Spend 2026](https://www.viberank.app/blog/state-of-ai-coding-2026) reports 29,230 coding days from 792 volunteer developers. Daily API-equivalent median and P90 were $29 and $215. An unfinished day can be compared only as a running total with full price coverage.
- [Tokscale methodology](https://tokscale.ai/methodology) describes self-selection and the effect of cached context. Voluntary public profiles and cumulative totals are not pooled with company samples.

These are historical anchors. Differences in tools, periods, prices and sampling make population percentiles or global headcounts unjustified. Neither high usage nor a high list-price ratio establishes productivity or savings.

### Valuation

The price sheet in **Method** uses a fixed reference scenario. Read `collector/league/stats.mjs` for the exact allowlist and per-million USD rates. Sources are the [OpenAI price sheet](https://developers.openai.com/api/docs/pricing/), [GPT-6.2 Sol model page](https://developers.openai.com/api/docs/models/gpt-6.2-sol) and [Anthropic API pricing](https://platform.claude.com/docs/en/about-claude/pricing). Standard short-context pricing and 5-minute Claude or 30-minute GPT-6.2 cache writes are assumed. Pricing snapshot reviewed December 2026. Discounts, long-context premiums, other cache durations, tools and actual subscription charges are outside this estimate.

API equivalent = (new input × input rate + cache reads × read rate + cache writes × write rate + output × output rate) / 1,000,000. The estimated subtotal reports coverage. Unknown rates or missing components do not default to a family price. The multiple divides the fully priced monthly estimate by the full monthly fee entered locally.

## Three modes

- **Join the community ranking** starts off. Opening the community panel makes no requests to the League service. Dashboard provider settings are independent.
- **Read only** requires an explicit lookup. Only the UTC period and group are queried, without a score, cookie or participation credential. The service returns cumulative counts at coarse 1/2/5 thresholds. Adjacent intervals are combined until each contains at least five entries. The client compares its rounded score locally and displays a range of entries strictly below it. Broad or suppressed ranges never become point estimates or global ranks.
- **Join the community ranking** requires a separate preview and confirmation for every submission. A pseudonymous credential is stored per web origin or in local Mac preferences. Use only one client. Switching off cancels pending requests and returns to read-only lookups. Mac users can share a confirmed rank, period and board size via the system share sheet without sharing token totals. Use Withdraw first to remove existing submissions. The server cannot verify one person per credential or prove the reported usage. Groups and changing distributions can still reveal information.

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

Enter the deployed HTTPS origin without a path. The Worker accepts loopback browser origins. Each confirmed PUT carries only UTC period, total rounded down to thousands and an optional band (Private means overall only). The browser sends a random 256-bit bearer credential for updates and deletion. D1 stores a one-way digest, period, integer thousands and tier. Exact fees, individual models, component totals, geography, session fingerprints and account data are excluded. Use the same server to compare users. Operators should disable request logging, protect the database, publish a privacy notice and provide abuse reporting before inviting participants. Edge infrastructure processes IPs for rate limiting. Server operators and other observers could correlate distinctive scores. This is pseudonymous participation.

One entry per credential and period is replaced on resubmission. A budget score also counts toward the overall board. The service only releases results for groups of at least 20. Only the submitting credential can retrieve its exact place. No individual leader scores are listed. Equal scores share competition rank. Top percentage uses the last tied position divided by group size, rounded up. Results are self-reported browser entries. Rate limits and input validation cannot prevent forged logs, multiple identities or inference from repeated queries. There is no proof of individual identity or entitlement. Do not use for prizes or employee evaluation.

**Withdraw** removes all entries for the stored credential on that origin. Do it before clearing site data. Without the credential the operator cannot associate you with a score. Daily cleanup removes periods older than the month containing the 62-day cutoff. This retains approximately 62–93 days of period data, subject to platform backup policies. No background requests are made by the League page.
