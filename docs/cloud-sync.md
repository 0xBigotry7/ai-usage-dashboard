# Cloud Sync

## Connect two computers

Each computer reads its own local subscriptions. Use one BurnRings account on both computers. The default sync service is `https://api.burnrings.com`. Versions up to 1.5.1 reach the same service at its former address, so they and newer ones sync with each other. You can also run your own Worker.

1. On each Mac, open **Settings › Sync & Privacy › Connect account…** and sign in to the same BurnRings account. In another network mode, opening the sheet changes nothing. Pressing one of its sign-in buttons switches this Mac to Cloud Sync, and it goes back to the earlier mode if nobody is signed in at the end, or at the next launch if the app was quit in between. Public feeds, BurnBoard visibility and provider queries stay as they were. A Mac in **Local Only** still asks no provider until you allow it.
2. With GitHub or Google, approve in the browser. The browser returns to the collector on this computer and BurnRings comes to the front. **Use a code instead** shows a code to paste, for a browser that cannot reach this computer. Email and recovery codes work as before. Save a recovery code somewhere private.

Nothing else needs switching on. Signing in starts the sync of eligible daily token counters and hourly quota readings, and the second Mac downloads what the first has sent before it finishes signing in, or directly after a browser sign-in. You can leave the window closed. Public leaderboard publication stays off unless you enable it separately. Automatic updates to private circles wait while a sign-in is open. If you had them on, they resume with Cloud Sync, and the sheet says so.

On **Overview**, the other computers' rings join your own, and **All my devices** adds up the tokens of all of them for today and this month. Synced usage is counted in UTC days and months. In the hours when UTC is in another month than you are, the total carries that month's name. Every other figure there is this Mac's alone, so that no usage is priced, exported or uploaded twice. ZCode and MiniMax Code tokens do not sync, so the total has only this Mac's. The same goes for Grok Build while the sync service is older than its support for it. The tooltip of the line names them. A tool switched off on this Mac counts where it is used, so the total is the same on each computer. The exception is an extra account or a [split one](configuration.md#separate-local-and-remote-accounts-on-macos): its tokens do not sync, and only the computer that has it counts them.

**Sync across my devices** is the pause switch. While it is off nothing syncs between your devices on its own, across restarts and a new sign-in to the same account. The sign-in then says that this Mac stays paused. **Sync now** still runs once. To sync token totals alone, turn off **Advanced › Include remaining quota**.

Two Macs of one model start out with the same name. The pencil beside this Mac in **Linked devices** renames it, for the other computers too.

For a computer that was lost or sold, see [Remove a computer](#remove-a-computer).

A sign-in lasts as long as this computer syncs, and ends after 90 days without a sync. The collector takes the new end from the header `X-Session-Expires-At`, in milliseconds since 1970, that the service sends with each answer, if it is later than the known one and at most 400 days ahead. It is saved when it has moved by a day. A service that does not send the header ends the session 90 days after the sign-in. The other computers' rings and the total then leave the Overview, which says why and offers to sign in again. What was synced is kept.

### Computers connected before this version

- Sync switched off stays off, and nothing is offered.
- Sync on with quota sharing on is unchanged.
- Sync on with quota sharing off keeps sending token totals only. Older versions stored the same value for "never asked" and "switched off", so BurnRings does not guess. It asks once, in **Settings › Sync & Privacy**. **Not now** is remembered.
- Automatic publication keeps its setting.

This path uses no private dashboard URL, view code, fleet secret, shared folders, or remote shell. Provider logins remain on their original devices. An online device cannot refresh an offline computer's account.

### What the cards mean

- Quotas are kept as one sample per UTC hour. The displayed time is when the service received the last change in that hour. For a server that does not report it, it is the start of the hour. A reset that has passed, a sample at least 24 hours old, or a device absent from the last linked-device list suppresses the corresponding card or window. The collector keeps the most recent sample for each window.
- A plan used on this computer and on another is one card with the newer reading of each limit. Sync does not send provider usernames, so the receiving device tells it from the readings:
  - A weekly or longer limit is the same one if its two resets agree to the minute. A reset on a quarter of an hour can be the calendar's and proves nothing, except for Claude, whose weeks end on the hour.
  - A 5-hour limit is the same one if its resets agree to the second and are not on a whole minute. Limits that roll, such as Kimi's and OpenCode Go's, are left out.
  - Without that, three different readings that are equal in the same hours of one cycle are enough.
  - A prepaid balance is the same one if both show the same sum in the same hour, twice, or once if it is not a whole number.
  - Two running cycles that end at different times, or usage that is lower than what the other computer read before it, mean two accounts and two cards. A device label, provider or plan name alone proves nothing.
- This check is a heuristic. Two accounts of one provider whose weeks end in the same minute share a card until their usage tells them apart, usually within about an hour of both being used. [Separate local and remote accounts](configuration.md#separate-local-and-remote-accounts-on-macos) keeps both for Antigravity, Codex, Grok and Kimi. Two other computers on one plan still show a card each on a third that does not read it. Matching only changes the display. Hourly history stays separate and percentages are never added.
- Only the **primary local account** for each provider is eligible for hourly Cloud Sync. Extra accounts and both slots of a split local/remote account stay out of these uploads, even if an extra account has `publish: true` for the separately configured hosted dashboard. Hosted dashboard publishing is unchanged.
- Only samples recorded as local by the upgraded collector are eligible. Pre-upgrade rows, manual readings, imported or hosted snapshots and remote agent cards are excluded. After upgrading, collect a new local reading before syncing.
- If an older hosted dashboard is also configured, its default quota card can fill an absent local slot. An automatic hosted card with every reset in the past and a reading at least 24 hours old no longer does so. Explicitly enabled or split accounts and balances are preserved.
- On Mac, remote cards show available hourly history. The collector joins daily rows to the device that supplied the winning count. Priced rows can show an API cost estimate for UTC dates. Set a monthly price on this Mac for that specific card to estimate payback. Missing counters or incomplete pricing cannot establish a payback ratio. The app keeps these views separate from local billing, stored history and outbound sync. A server running older software may only return one sample across all machines for a given provider, window and hour. Upgrade the Worker for separate cards.
- Sync reuses the current UTC month of Overview session counters for enabled primary local sources. Codex, Claude Code, Kimi, Antigravity, OpenCode, Gemini CLI, Qwen Code, Command Code and Grok Build are supported. Grok Build counters are uploaded only after the service says it accepts them. Optional saved BurnBoard checkpoints can supply older days. Previous log directories, split or extra accounts, imported reports, backups and cloud cards stay out of outgoing counters. Confirmed daily sessions are sent again only for larger counts or richer breakdowns. The inspector on a running collector uses its available Overview snapshot. The standalone offline preview only has saved files.
- **My usage**, trial ranks and automatic circle scores combine local counters with eligible synced rows. After an upgrade, the next pull identifies the device for each winning row. The report labels periods with remote contributions. A daily session digest is scoped to your sync account. For a matching UTC date, source, model bucket and digest, the larger count wins. Different sessions add up even under one provider login. Renaming a copied session can prevent matching. Local imports are separate. A missing or expired cloud session falls back to the local report.

### What happens on a quiet device

After the first download, the collector checks for changes every 15 minutes.
In between, every 5 minutes, it compares only this computer's quota readings
with the last confirmation, without reading session logs. An unchanged
reading contacts nobody until the next hour begins, which has a sample of its
own. A changed one is sent and the other devices' changes are fetched along
with it. Opening the Mac window, the menu bar popover or the notch panel, or
waking the computer, also fetches changes, at most once a minute. A ring that changes on one computer is therefore usually
sent within about 6 minutes and appears elsewhere when somebody looks, or
within 15 minutes otherwise. Token totals leave at most every 15 minutes.
A service that is down or overloaded is asked again after 15 and 30 minutes,
then once an hour. Opening a window still asks at once.
A quiet check sends one authenticated pull. It skips the upload when its label,
daily counters and shared hourly readings already match the last confirmation.
It also skips automatic publication when the same account, period and token
revision were already covered. Explicit publication still runs. Each device
confirms its own hourly readings, including changes to a reset time or balance
within the same hour. The outbound preview uses these same comparisons.

A compatible collector asks for `changes=1` and stores separate `dayCursor`
and `hourCursor` revisions with the cached data. Only hourly sharing uses
the second cursor. The Worker returns complete replacements for changed UTC
dates and hours, including an empty replacement after a purge. A late log
from last month and a mirrored session switching devices both work this way.
An empty list means no change. A null list requests replacement of the whole
stream, including after more than 64 changed buckets. A malformed change
response leaves the last good data in place and resets the cursors for retry.
Disabling hourly sharing clears the local hourly cache and cursor.

Older servers return a full snapshot. Older clients can keep using the
original full pull. In both cases, ordinary token and quota settings still
apply. The first download and recovery still need room for a full snapshot.

### First sync on a busy device

A large backlog may take a few minutes. Leave BurnRings running. The
collector sends up to 400 daily counters at a time. If the service asks it
to wait, it retries the rejected request up to twice and rechecks the
source settings before resending a batch. After a recorded sync failure,
the next sync pulls confirmed counters first. While an upload of ten requests
or more runs, **Settings › Sync & Privacy** says how many of its days are
complete, in the place of the last sync. The full cloud history response
is capped at 32 MiB. Other responses retain the 8 MiB limit.

### A linked device shows quota but no tokens

Check **Sync & Privacy → Linked devices**. Activity can reflect a quota
update alone. The token date comes from uploaded daily counters. Update the
sending device to a build with automatic Overview sync. Check that its
Overview has usage from a supported primary tool and that sync is not paused.
A quota percentage alone cannot establish a token count. BurnBoard history
can stay off. The receiving Mac picks up counters on its next sync.

## Remove a computer

Each other computer under **Settings › Sync & Privacy › Linked devices** has **Remove…**. Use it for one that was lost or sold. This computer has **Disconnect** instead.

- The service ends the session at once. Whoever has the computer can neither upload with it nor fetch what the others send.
- Here, its row, its rings and its tokens are gone at once, in **All my devices** and in **My usage**. Your other computers follow with their next sync. A session that a computer still linked has too, for example because it was set up from the old one, goes on counting.
- What it uploaded stays with the account. A **combined ranking** on BurnBoard goes on counting it, and circle scores are never lowered. A circle counts on from the computers that are left, so a score of the running day or month stands still until they have passed it. Deleting the cloud account is the only way to delete its token counts.
- It works during a pause and while an upload runs. It needs the **Cloud Sync** mode, a connection and an open sign-in. Without a connection nothing changes, and the computer stays in the list.

The removed computer learns of it with its next request, normally within 15 minutes while BurnRings runs there, or when it is opened. It then says that it was signed out on another computer, deletes what it had downloaded from the others and contacts the service no more. While it is off, offline or paused it cannot find out, and keeps what it had downloaded until then. Updates to its private circles stop as well, although circles have keys of their own. Its own usage stays on it. It gets back in only when somebody signs in there, as a new entry in the list. Sessions that it uploads again are counted once.

The provider logins on that computer have nothing to do with BurnRings. End them with each provider.

## Correct a wrong upload

A sync only raises the counts stored for a session. When this device counts less than it did, for example after a duplicated log folder was removed, the cloud keeps the higher figure.

**Settings → Sync & Privacy → Replace cloud totals…** makes the cloud match this device again. It first shows the tokens and days on both sides. After you confirm, it deletes the daily totals of this device, uploads what it counts now and keeps you signed in. Other devices, hourly quota samples and publishing choices stay as they are.

- The deleted copy cannot be restored. Days that this device can no longer count are gone, so compare the day counts first. With saved BurnBoard history off, only the current month is uploaded again.
- A session that another device also uploaded stays at that device's count.
- Signing out and in again makes this computer a new device entry. Sessions it has uploaded again since then are deleted from the earlier entry too. Older ones stay there.
- If the upload stops halfway, the next sync completes it. While sync is paused, that is **Sync now**. Replacing works during a pause, sends token totals only and does not end the pause.
- It needs an open sign-in. Once that has expired, nothing is compared or deleted until you sign in again.
- Published scores follow with the next publication of each period. Replacing does not turn publication on.

## Privacy controls

On macOS, switching out of Cloud Sync blocks new cloud requests, cancels pending work, and turns off automatic sync, automatic publication and hourly quota sharing. Turning off quota sharing clears its local cloud cache. Returning to Cloud Sync while still signed in resumes sync and quota sharing if they were on. Automatic publication stays off until you choose it again. The collector checks its policy before each request, including background jobs. In Cloud Sync mode, opening the sign-in requests the available login methods. In the other modes it requests nothing until you press one of its buttons.

On the command line, `npx burnrings inspect-outbound` previews the next push from available data. Use `--json` to inspect each batch's size and row counts. Before a sign-in, the preview is what the first upload would hold, quota and Grok Build tokens included. A service that does not accept Grok Build yet gets the rest. It shares serialization and source filters with the uploader. It audits every batch, shows a bounded sample of the first batch and records recent sends in memory. The offline preview reads local files without contacting the sync service. Different timestamps, environment overrides, or live readings can change the next payload.

Enabling automatic ranking publication on a connected Mac saves the choice
and starts a sync immediately. It can publish the rounded account total on
that sync and on subsequent syncs. No second confirmation is needed. Viewing
a local BurnBoard report does not enable publication.

Desktop sources set to **Off**, sources excluded via `USAGE_HUB_PROVIDERS`, and those disabled via `USAGE_HUB_DISABLE_PROVIDERS` are excluded from new uploads, even if their checkpoints remain on disk. Previous uploads and already published scores remain on the server. Signing out revokes the current session when the server is reachable and frees its device slot. History remains recoverable. Deleting the cloud account while connected removes its synced history, sessions and account-linked leaderboard data.

### Data sent to the service

Usage pushes contain a device label on the first batch, sanitized daily counters and, unless switched off, hourly samples of quota percentages, prepaid balances and reset times. The counters are this UTC month's and, if you let BurnBoard save history on this computer, all saved days. The samples reach back up to 31 days, and the service deletes them after about a month. Each session is represented by an account-specific digest. The collector excludes prompts, transcript text, paths, raw session IDs and provider credentials from usage pushes. The Worker rejects unrecognized fields. The Mac app proposes the model, such as "Mac mini", as the device label, never the computer's own name. Labels and explicitly chosen handles can be edited text. Avoid anything identifying. The service receives your IP address and can read the stored counters.

Sign-in has a separate data flow. GitHub and Google use a stable provider ID and may supply an avatar URL. Email sign-in sends the address to the Worker and mail service to deliver a code. New OAuth accounts and email accounts without an explicit handle receive a random `Ringer-` alias by default (`handle_custom = 0`) so profile names are never published without consent. After linking, owners can switch to their suggested account username, set a moderated custom display name, or revert to an anonymous alias via `PATCH /v1/auth/handle` (`POST /api/cloud-sync/handle` locally); all custom and account-name handles are checked against `league_words` and Open League uniqueness. Existing pre-upgrade OAuth accounts (`handle_custom = 0`) still upgrade old auto-generated handles on authenticated access. An existing Open League alias stays aligned with the account handle. Review any previously supplied email or recovery-code handle before publishing.

### Cloud Sync storage

| Table | Stored Columns | Purpose |
| --- | --- | --- |
| `sync_accounts` | `id`, `handle`, `provider`, `provider_sub`, `provider_handle`, `handle_custom`, `avatar_url`, `recovery_hash`, `recovery_salt`, `member_digest`, `created_at`, `updated_at` | Persistent account identity (`provider` in `recovery \| github \| google \| email`, unique `(provider, provider_sub)`). `provider_handle` holds an optional moderated account-name suggestion shown only to the authenticated owner; `handle_custom` distinguishes explicitly chosen names from default anonymous aliases. Recovery codes stored only as PBKDF2-SHA256 (100,000 iterations + 128-bit salt); email accounts store only salted SHA-256 `email_hash` in `provider_sub`. |
| `sync_devices` | `id`, `account_id`, `label`, `platform`, `created_at`, `last_seen_at` | User-chosen display labels for linked machines (max 20 active devices per account). `last_seen_at` is written at most once an hour, so it can be an hour too early. |
| `sync_sessions` | `token_hash`, `account_id`, `device_id`, `created_at`, `expires_at`, `last_used_at` | Device bearer sessions stored **only** as SHA-256 digests. They end `90` days after the last use, see [How long a sign-in lasts](#how-long-a-sign-in-lasts). |
| `sync_email_otps` | `email_hash`, `code_hash`, `code_salt`, `requested_handle`, `attempts`, `send_count`, `window_started_at`, `last_sent_at`, `created_at`, `expires_at` | Ephemeral 6-digit Email OTP challenges (`10`-minute TTL, max `5` attempts before lockout, per-email send rate limit). **Never stores plaintext email addresses or plaintext OTP codes.** |
| `sync_daily_usage` | `account_id`, `device_id`, `utc_date`, `source`, `model`, `session_hash`, `total_tokens`, `input_tokens`, `cached_tokens`, `cache_write_tokens`, `output_tokens`, `reasoning_tokens`, `updated_at` | Sanitized daily token counters (`source` allowlist: `codex\|claude\|kimi\|antigravity\|opencode\|gemini-cli\|qwen-code\|command-code\|grok`; `model` is a public name, `other`, or `other:` and a [later public name](#adding-model-names); bounds `0 <= tokens <= 1e12`). |
| `sync_quota_hourly` | `account_id`, `device_id`, `provider_id`, `window_id`, `hour_bucket`, `used_percent`, `remaining_value`, `unit`, `resets_at`, `updated_at` | Hourly downsampled quota/balance snapshots, unless switched off (`0 <= used_percent <= 100`; primary account only). Deleted at the age of 32 to 33 days. |
| `sync_partitions` | `account_id`, `kind`, `bucket`, `revision`, `rollup` | Migration 0003. One version per changed UTC date or hour. A daily rollup stores deduplicated source/model totals and device totals. Empty buckets let peers apply removals. Account deletion removes them. Versions of hours go together with their readings, except the newest of the account. |

The Worker also uses short-lived `sync_oauth_states` and `sync_oauth_handoffs` for single-use sign-in state and handoff codes. Expired sessions, OAuth state, handoffs and OTP challenges are pruned by the scheduled job.

The same job deletes quota readings older than 32 days from all accounts, also from those that nobody uses any more. No app reads more than 31 days. It works in transactions of at most 50 accounts and 1,000 readings, so that sync requests in between do not wait long. Devices download nothing again for it: they see one changed hour without readings. Expired device slots are reclaimed on relink.

### How token totals are combined

- **Within one device (`POST /v1/sync/push`)**: Rows are keyed by `(account_id, device_id, utc_date, source, model, session_hash)`. Re-pushes retain `MAX(existing, incoming)` on `total_tokens` (and the richer breakdown on ties), so log rotation or partial rescans never erase prior readings. `DELETE /v1/sync/usage` removes all daily rows of the calling device, and only those, so that it can upload lower counts.
- **Across devices (`GET /v1/sync/pull` & `POST /v1/sync/leaderboard/publish`)**: Each local session key is hashed with the account ID (`SHA-256("aiud-sync-session:v1:" + accountId + ":" + source + ":" + utcDate + ":" + key).slice(0, 32)`).
  - A **mirrored session** synced between two machines shares the same `(utc_date, source, model, session_hash)` and is deduplicated via `ROW_NUMBER() ... ORDER BY total_tokens DESC` so only the largest reading counts.
  - Apps leave out the rows of a device that is gone. A pull with `changes=1` therefore gives a linked device's row of a mirrored session before that of one that is gone, and removing or signing out a device gives the days it shared with a linked one a new version, so that the others load these days again. The leaderboard keeps the largest reading of all.
  - **Distinct sessions** on different machines produce distinct `session_hash` digests and are summed cleanly.
  - A row whose model starts with `other:` names a part of the row `other` with the same key. No total, rollup or score counts it again. See [Adding model names](#adding-model-names).
- **Persistent Leaderboard Identity**: Every `sync_accounts` row has a deterministic server-derived `member_digest`. Publishing via `POST /v1/sync/leaderboard/publish` computes the account's true deduplicated cross-device total directly in D1 and upserts `(room, member_digest, period)` in `league_results`. Switching devices or clearing browser storage never creates duplicate entries.

---

## Sign-in methods

Clients discover available methods using `GET /v1/auth/providers`.

```json
{
  "recoveryCode": true,
  "github": false,
  "google": false,
  "emailOtp": false
}
```

### How long a sign-in lasts

A device stays signed in while it is used. Its session ends after 90 days without a request. A sync in the background counts as use.

- The service moves the end of a session on an authenticated request, at most once a day, so the session ends 89 to 90 days after the last request. A request refused by the rate limit does not count.
- A session that has expired or was removed never comes back. The device signs in again and gets a new one.
- Every successful answer to a request with a session carries `X-Session-Expires-At`, the end in milliseconds since 1970. It is missing when the request itself ended the session: signing out, removing the own device or deleting the account.
- There is no upper limit on the age of a session in use. `DELETE /v1/auth/devices/<device id>` ends the session of another device of the account. In the Mac app this is [**Remove…**](#remove-a-computer). Its history stays unless the request has `?purgeData=1`, which the app does not use. The web dashboard does not list the devices. The collector has the same under `POST /api/cloud-sync/devices/remove` with `{ "deviceId": "…" }`.
- A device without a valid session stops counting towards the limit of 20 at the next sign-in to the account. It then leaves the list, and its history stays.

Clients up to v1.4.1 do not read the header. They sign out 90 days after the sign-in, whatever the service says. After the next sign-in the same computer is in the device list twice. The older entry goes at the first sign-in to the account after its session has ended, which takes up to 90 days.

### Recovery code

1. Device #1 calls `POST /v1/auth/register` with `{ handle, deviceLabel }`.
   - Handle must be 2–24 valid characters (checked against `league_words` moderation table) and unique case-insensitively.
   - The service generates a 150-bit recovery code (`AIUD-XXXXXX-XXXXXX-XXXXXX-XXXXXX-XXXXXX`), stores only its salted PBKDF2-SHA256 hash in D1, issues a 256-bit device bearer token (`aiud_s_...`, stored only as SHA-256), and returns `recoveryCode` **once**.
2. Device #2 calls `POST /v1/auth/link` with `{ handle, recoveryCode, deviceLabel }`.
   - Verified in constant time via PBKDF2-SHA256 + timing-safe comparison.
   - Issues a fresh device session token and immediately pulls merged cloud history.

### One return address for several hosts

A Worker can answer at more than one address. By default a sign-in with GitHub or Google returns to the address where it started, so each of them has to be registered there. Set `SIGN_IN_ORIGIN` to have all of them return to one:

```jsonc
"vars": { "SIGN_IN_ORIGIN": "https://api.example.com" }
```

It takes an `https` address without a path. Anything else counts as not set. To change the address of a running service:

1. Register the new callback address at GitHub and Google next to the old one. GitHub takes up to ten. Google says that a change can take from five minutes to a few hours.
2. Set `SIGN_IN_ORIGIN` and deploy. A sign-in that is already open returns to the old address and still works there.
3. Remove the old callback address once no Worker that uses it can come back.

### GitHub OAuth
Enabled automatically when `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are configured on the Worker:
1. Create a GitHub OAuth App with callback URL `https://<your-worker-host>/v1/auth/github/callback`.
2. Configure Worker secrets:
   ```bash
   wrangler secret put GITHUB_CLIENT_ID
   wrangler secret put GITHUB_CLIENT_SECRET
   # Recommended server pepper for leaderboard member_digest & email_hash derivation:
   wrangler secret put SYNC_PEPPER
   ```
3. `GET /v1/auth/providers` advertises `"github": true`.
4. `GET /v1/auth/github/start` generates a provider-scoped HMAC-signed single-use state token and redirects to GitHub requesting only `read:user` scope (loopback-only `callbackUrl` allowlist).
5. `GET /v1/auth/github/callback` verifies and consumes the state token, exchanges the code, fetches the user's GitHub ID/login/avatar, upserts `sync_accounts(provider='github', provider_sub=...)`, and issues a 5-minute single-use handoff code (`aiud_gh_...`).
6. The local collector or macOS app exchanges the handoff code via `POST /v1/auth/github/exchange` for a device session token.

With a `callbackUrl`, step 5 redirects there with `code`, `handle` and `provider`. The Mac app uses the collector's own address, `http://127.0.0.1:<port>/api/cloud-sync/oauth/callback`, with a random `state` that is kept in memory, works once and expires after 10 minutes. The collector exchanges the code itself and redirects to a page without it. Google sign-in works the same way. A Worker without a callback, or an older collector, shows the code to paste.

### Google OAuth
Enabled automatically when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are configured on the Worker:
1. Create an OAuth 2.0 Web Client in Google Cloud Console with authorized redirect URI `https://<your-worker-host>/v1/auth/google/callback`.
2. Configure Worker secrets:
   ```bash
   wrangler secret put GOOGLE_CLIENT_ID
   wrangler secret put GOOGLE_CLIENT_SECRET
   ```
3. `GET /v1/auth/providers` advertises `"google": true`.
4. `GET /v1/auth/google/start` generates a provider-scoped HMAC-signed single-use state token, enforces loopback-only `callbackUrl`, and redirects to Google requesting minimal OIDC scopes (`openid profile`).
5. `GET /v1/auth/google/callback` verifies and atomically consumes the state token, exchanges the authorization code at `https://oauth2.googleapis.com/token`, reads `https://openidconnect.googleapis.com/v1/userinfo`, upserts `sync_accounts(provider='google', provider_sub=sub)` (never persisting the email address in D1; only Google `lh*.googleusercontent.com` avatars are retained), and issues a 5-minute single-use handoff code (`aiud_go_...`).
6. The local collector or macOS app exchanges the handoff code via `POST /v1/auth/google/exchange` for a device session token. Subsequent sign-ins from Device #2 automatically link to the existing Google account.

### Email verification code

Enable email sign-in by configuring Cloudflare Email Service, Resend or a custom mailer webhook on the Worker.

- **Option A — [Cloudflare Email Service](https://developers.cloudflare.com/email-service/)**, in the Wrangler configuration:
  ```jsonc
  "vars": { "EMAIL_SENDER": "login@example.com" },
  "send_email": [{ "name": "EMAIL", "allowed_sender_addresses": ["login@example.com"] }]
  ```
  1. Onboard the domain under **Compute › Email Service › Email Sending**. Sending to any address needs the Workers Paid plan.
  2. Turn **Email preview** off in the domain's settings. It is on for a new domain and keeps whole messages, code included, for about seven days.
  3. Cloudflare's activity log keeps sender, recipient and subject for about a month. The code is therefore not in the subject.

  A new account may send only a limited number of mails a day. When the service refuses a mail, fails or has not answered after 4 seconds, the Worker uses B or C if one of them is configured. Without them, or when they fail too, it waits up to 12 seconds for that answer. It logs the error code only. A mail that was accepted and then bounced is not sent again.
- **Option B — Resend REST API**:
  ```bash
  wrangler secret put RESEND_API_KEY
  wrangler secret put EMAIL_FROM        # e.g. "BurnRings <sync@yourdomain.com>"
  wrangler secret put SYNC_PEPPER       # Recommended secret salt for email_hash
  ```
- **Option C — Custom HTTPS Mailer Webhook**:
  ```bash
  wrangler secret put EMAIL_WEBHOOK_URL   # Must be https://...
  wrangler secret put EMAIL_WEBHOOK_TOKEN # Optional Bearer token header
  ```
  The Worker POSTs `{ "to": "...", "code": "123456", "expiresInSeconds": 600, "app": "BurnRings" }` with a 10-second timeout.
- **Unconfigured**: `GET /v1/auth/providers` advertises `"emailOtp": false`, and `/v1/auth/email/start` / `/v1/auth/email/verify` return `503 { "error": "Email verification is not configured on this server" }`.

**Privacy & Security Guarantees:**
1. Plaintext email addresses and plaintext 6-digit codes are **never** stored in D1 or `~/.usage-hub/cloud-sync.json`.
2. D1 stores only a salted SHA-256 hash of the normalized lowercase email (`email_hash`) and a per-challenge 128-bit-salted SHA-256 hash of the 6-digit code (`code_hash`).
3. Challenges expire after **10 minutes (`600s`)**, allow at most **5 verification attempts** before automatic lockout/invalidation (`429`), use constant-time comparison, and enforce both per-IP and per-email rate limits.
4. On first sign-in, a requested valid `handle` is moderated via `league_words` (or a random alias is generated if omitted). On Device #2, verifying the same email automatically resolves to the existing `sync_accounts(provider='email', provider_sub=email_hash)` row, registers Device #2, and pulls merged history immediately.

---

## Addresses of the service

The hosted service answers apps at `https://api.burnrings.com`. Versions up to 1.5.1 go on using its former address, with the same accounts.

Its pages, the privacy notice at `/` and invitations at `/join`, are at `https://burnboard.burnrings.com`. With `PAGES_ORIGIN` set to an `https` address without a path, a Worker answers `/` and `/join` at every other address with a redirect to it. The browser carries the invitation after `#` along, and no server sees it. Requests under `/v1/` are never redirected, because apps refuse redirects. Without the setting, the pages are shown at every address.

---

## Worker rollout for operators

See [cost monitoring](cloud-costs.md) for a read-only usage and growth check.
The existing rate-limit binding covers sync, sign-in and circle requests.
The example sets one budget to 30 requests per 60 seconds. Sign-in and
circles share one budget per network, and each email address has one more.
A signed-in device has four budgets, so 120 sync requests a minute, its
account has eight and a network has sixteen. Invalid sessions share one failure
budget, and each costs as much of the network's budget as four valid ones.

Sessions that end after 90 days without use need no migration. Once the
Worker is deployed, a session that is still valid gets its new end with its
next request. An earlier Worker keeps the stored date and stops moving it.

### Fresh database

Copy [the example](../league/wrangler.example.jsonc) to the ignored file `league/wrangler.local.jsonc` and configure the dedicated League D1 database. Run these commands only against a new, verified target.

```bash
wrangler d1 execute ai-usage-league --config league/wrangler.local.jsonc --remote --file=league/schema.sql
wrangler d1 execute ai-usage-league --config league/wrangler.local.jsonc --remote --file=league/circles.sql
wrangler d1 execute ai-usage-league --config league/wrangler.local.jsonc --remote --file=league/sync.sql
wrangler d1 execute ai-usage-league --config league/wrangler.local.jsonc --remote --file=league/migrations/0003_sync_partitions.sql
```

### Adding Grok Build to an existing database

Apply [0004_sync_grok_source.sql](../league/migrations/0004_sync_grok_source.sql) **as one transaction, after 0003 and before deploying the Worker** that accepts `grok`. It rebuilds `sync_daily_usage` with the wider constraint, copies every row and creates the index and the four `sync_day_*` triggers again. Day versions and rollups are kept, so clients do not pull their history again. Compare the row count before and after. A database created from the current `sync.sql` already accepts `grok`.

Clients and service can be updated in either order. `GET /v1/sync/pull` takes `sources`, the comma-separated sources the client knows, and answers with the `sources` the service accepts. Without the parameter it leaves out Grok Build rows, which older clients would refuse. Such a client therefore shows a smaller merged total than the device totals and the League, which count every source. Rolling back is not free once Grok Build rows are stored: the previous Worker returns them to every client, older clients then reject the whole pull, and publishing an account that has them fails. Prefer a fix that keeps the `sources` handling, or remove the `grok` rows first.

### Adding model names

This needs no migration. Apps and services up to 1.5.1 share one fixed list of model names and count every other model as `other`. Such a service refuses a whole upload over a name that it does not know. Such an app stops its sync if a session has both a row `other` and one with such a name. And a row that changes its name counts twice. So a model that gets its name later still counts in the row `other`, and a second row says how much of that goes by which name. Its `model` is `other:` and the public name, such as `other:gpt-6-luna`. Totals are therefore the same in every version.

Clients and service can be updated in either order. `GET /v1/sync/pull` takes `names=1`. The answer then lists the later `names` that the service accepts, and has the rows with such a name apart from `mergedRows`, as `namedRows`. Without the parameter they are left out. A client uploads names only once it has had such an answer, and no later name that is missing there. So after an update the second sync sends them. The first one loads all days once more. In an account with more than 80,000 rows the names of the oldest days stay out, as a client reads answers up to 32 MB.

A new name goes into `laterNames` in [stats.mjs](../collector/league/stats.mjs), never into the list above it. List only names that the vendor publishes. A name with something around it, such as `openai/gpt-6.3-astra`, is sent only if it is in the price list.

Rolling back the Worker is not free once names are stored. For each day that changes after that, the version before returns their rows to every client and refuses to publish a score. The clients then keep the totals they have and report "Incomplete daily snapshot", and the League keeps its last score. Deploy the earlier Worker first, then delete these rows:

```sql
DELETE FROM sync_daily_usage WHERE model LIKE 'other:%';
```

The clients go on by themselves with their next syncs. Only the names are lost, and clients send them again once the service accepts them. If this version is deployed again, everything is right again even without that statement.

### Existing database with the first eight sources and handle preferences

1. Back up the database and test on a disposable copy. Confirm that
   `sync_daily_usage_account_date` and `sync_quota_hourly_account_bucket`
   exist. Inspect the schema and migration ledger before applying anything.
   Databases created from the current `sync.sql` already have the changes
   from 0001 and 0002. Do not rerun those migrations on such a database.
2. Apply [0003_sync_partitions.sql](../league/migrations/0003_sync_partitions.sql)
   before deploying this Worker. It is additive and safe to reapply. It
   seeds existing days, leaves source records in place and installs triggers
   that advance versions in the same transaction as each write. Run it
   after any migration that rebuilds a source table.
3. Verify the eight `sync_day_*` and `sync_hour_*` triggers, check that
   history counts are unchanged, then deploy the Worker before distributing
   collectors. The first read builds missing daily summaries. Repeat a sync
   with no edits and check for empty changes. Test a corrected older day and
   a device purge with disposable accounts.
4. To roll back, restore the previous Worker and leave the additive tables
   and triggers in place. Older Workers can still serve full pulls. Never
   drop revision history while a client could still be using a cursor.

### Upgrading a four-source database

The original `sync_daily_usage` table only accepted Codex, Claude, Kimi and Antigravity. Reapplying `sync.sql` leaves the old constraint in place. Mixed batches can still return 503 until the migration runs.

1. Verify your Worker configuration points to the dedicated League database. Inspect the table definition and row count. Make a recoverable backup and validate the upgrade on a copy first.
2. If the original four-source constraint is present, apply [0001_sync_daily_sources.sql](../league/migrations/0001_sync_daily_sources.sql) through D1 migrations as **one transaction**. The migration rebuilds this table, copies the original counters with their account, device and session keys, and recreates the account/date index. It does not alter authentication or quota rows.
3. Confirm the row count, index and account foreign key. Check handle preferences and complete the 0003 upgrade above. Then apply 0004 as described above. Check that every value of `sources` in [the source registry](../collector/league/stats.mjs) appear in the new constraint. Deploy the updated Worker before releasing the clients.
4. Verify a test account can push a mixed batch, replay it without increasing totals, and read distinct quota windows on a second device. Local regression tests use a temporary Wrangler D1 instance and synthetic login flows.

For a Wrangler configuration in `league/` with the default adjacent `migrations/` directory, review the pending migrations before applying them.

```sh
wrangler d1 migrations list ai-usage-league --config league/wrangler.local.jsonc --remote
wrangler d1 migrations apply ai-usage-league --config league/wrangler.local.jsonc --remote
```

For databases predating Google or email sign-in, also check the `sync_accounts.provider` constraint separately. The history migration only changes accepted usage sources.

## Local Collector Loopback API (`/api/cloud-sync/*`)

Credentials and cached merged cloud rows are stored locally in `~/.usage-hub/cloud-sync.json` with atomic temp-file writes and `0600` permissions.

All `/api/cloud-sync/*` endpoints enforce:
- Loopback peer (`127.0.0.1` / `::1`) and loopback `Host` header
- Loopback `Origin` allowlist + rejection of `Sec-Fetch-Site: cross-site`. The exceptions are `oauth/callback` and `oauth/done`, and only for a whole-page `GET` navigation. Frames, images and scripts are refused
- On every `POST`: exact same-origin **or** explicit `X-Usage-Hub-Local: sync` CSRF header
- On every `POST` as well: a signature made with the [local key](security.md#network-boundaries), `X-Usage-Hub-Signature: <seconds>.<code>`. `<seconds>` is the time now, in Unix seconds, and may be off by a minute. `<code>` is the HMAC-SHA256, in hex, of `<seconds> POST <path>`, a line feed and the body; its key is the text in `~/.usage-hub/local-key`. Without a right one the answer is `403`
- `GET /api/cloud-sync/status` **never** returns `sessionToken`, `recoveryCode`, email addresses, or OTP codes

### Endpoints

| Method & Path | Request Body | Response |
| --- | --- | --- |
| `GET /api/cloud-sync/status` | — | `{ connected, enabled, origin, handle, provider, avatarUrl, deviceId, deviceLabel, cloudAllowed, autoSync, includeQuota, autoPublishLeaderboard, syncedSources, paused, quotaOffer, signInExpired, signIn, lastSyncAt, lastError, devices, mergedSummary }` |
| `GET /api/cloud-sync/providers` | Optional `?origin=...` | `{ origin, recoveryCode, github, google, emailOtp, githubStartUrl, googleStartUrl }` (graceful offline fallback `{ recoveryCode: true, github: false, google: false, emailOtp: false }`) |
| `GET /api/cloud-sync/merged` | Optional `?includeQuota=1` | `{ version: 1, partial: false, rows, summary, connected, devices, quotaHourly? }` |
| `POST /api/cloud-sync/register` | `{ handle, deviceLabel?, origin? }` | `201 { ok: true, status, recoveryCode }` |
| `POST /api/cloud-sync/link` | `{ handle, recoveryCode, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/github/exchange` | `{ handoffCode, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/google/exchange` | `{ handoffCode, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/oauth/start` | `{ provider, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, url, expiresInSeconds }`. Open `url`, then watch `signIn` and `connected` in the status |
| `POST /api/cloud-sync/oauth/cancel` | `{}` | `200 { ok: true }` |
| `GET /api/cloud-sync/oauth/callback` | `?state&code&provider` from the browser | `303` to `oauth/done` |
| `POST /api/cloud-sync/email/start` | `{ email, handle?, origin? }` | `200 { ok: true, expiresInSeconds: 600, maskedEmail }` |
| `POST /api/cloud-sync/email/verify` | `{ email, code, handle?, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/sync` | `{ publishLeaderboard?, periods?, rooms?, includeDaily?, includeQuota? }` | `200 { ok: true, status, push, pull, publish }` |
| `POST /api/cloud-sync/replace` | `{ replace?, expectedTokens? }` | `200 { ok: true, replaced, cloud, local, status, push?, publish? }`. Only compares both totals unless `replace` is `true`. Then `expectedTokens` is the local total the user agreed to, and a lower one is refused |
| `POST /api/cloud-sync/refresh` | `{}` | `200 { ok, status, skipped?, reason? }`. At most one a minute, none while paused |
| `POST /api/cloud-sync/settings` | `{ autoSync?, autoPublishLeaderboard?, includeQuota?, deviceLabel? }` | `200 { ok: true, status }` |
| `POST /api/cloud-sync/disconnect` | `{ deleteCloudAccount? }` | `200 { ok: true, deletedCloudAccount, status }` |

### Quota controls

The persisted setting `includeQuota` is on for a new connection unless the sign-in request says `includeQuota: false`. Signing in again to the same account keeps this computer's settings. A manual sync can explicitly override it for that request. False skips the local quota read and both quota upload and download. The local merged endpoint returns its cached quota rows only in cloud mode when the persisted option is on and the caller requests them.

For implementation and tests, see [the collector client](../collector/cloud-sync.mjs), [the server](../collector/server.mjs), [the Worker](../league/sync.mjs), [the D1 migration tests](../tests/league-sync-worker.test.mjs) and [the sign-in and two-collector tests](../tests/sync-on-sign-in.test.mjs).
