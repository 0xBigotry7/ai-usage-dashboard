# Opt-In Cloud Sync & Persistent Accounts

AI Usage Dashboard remains **local-first and zero-account by default**. When Cloud Sync is off (`enabled: false`), the collector makes **zero** outbound requests to any sync service.

Users who explicitly opt in can connect their local collector to the Cloud Sync endpoints hosted on the League Worker (`https://league-api.sailinglabs.ai` by default, or self-hosted) to:

1. **Back up sanitized long-term usage history** so daily token totals and optional hourly quota snapshots survive uninstalls, OS wipes, and laptop migrations.
2. **Merge usage across multiple machines** (e.g. MacBook Pro + Mac mini + Linux server) automatically without double-counting mirrored sessions.
3. **Maintain one persistent leaderboard identity** across devices and browser resets, publishing true merged cross-device totals to Open League and joined circles.

---

## Privacy & Data Minimization Guarantee

Cloud Sync enforces strict allowlist sanitization on **both** the local collector (`collector/cloud-sync.mjs`) and the Cloudflare Worker (`league/sync.mjs`). Unknown fields (such as `prompt`, `messages`, `filePath`, `apiKey`, `hostname`, or `rawSessionId`) are stripped locally and rejected with `400` on ingest.

### What Cloud Sync NEVER sends or stores
- Prompts, chat messages, responses, or code snippets
- File paths, project names, or local directory structures
- API keys, OAuth tokens, or provider credentials
- Raw session IDs (only an account-salted one-way SHA-256 digest is sent)
- Real OS hostnames or email addresses (device labels default to generic OS labels like `macOS Device` and reject paths, emails, `.local` hostnames, and secret patterns)

### Exact Stored Cloud Schema (`league/sync.sql`)

| Table | Stored Columns | Purpose |
| --- | --- | --- |
| `sync_accounts` | `id`, `handle`, `provider`, `provider_sub`, `avatar_url`, `recovery_hash`, `recovery_salt`, `member_digest`, `created_at`, `updated_at` | Persistent account identity (`provider` in `recovery \| github \| google \| email`, unique `(provider, provider_sub)`). Recovery codes stored only as PBKDF2-SHA256 (100,000 iterations + 128-bit salt); email accounts store only salted SHA-256 `email_hash` in `provider_sub`. |
| `sync_devices` | `id`, `account_id`, `label`, `platform`, `created_at`, `last_seen_at` | User-chosen display labels for linked machines (max 20 per account). |
| `sync_sessions` | `token_hash`, `account_id`, `device_id`, `created_at`, `expires_at`, `last_used_at` | Device bearer sessions stored **only** as SHA-256 digests (`90`-day TTL). |
| `sync_email_otps` | `email_hash`, `code_hash`, `code_salt`, `requested_handle`, `attempts`, `send_count`, `window_started_at`, `last_sent_at`, `created_at`, `expires_at` | Ephemeral 6-digit Email OTP challenges (`10`-minute TTL, max `5` attempts before lockout, per-email send rate limit). **Never stores plaintext email addresses or plaintext OTP codes.** |
| `sync_daily_usage` | `account_id`, `device_id`, `utc_date`, `source`, `model`, `session_hash`, `total_tokens`, `input_tokens`, `cached_tokens`, `cache_write_tokens`, `output_tokens`, `reasoning_tokens`, `updated_at` | Sanitized daily token counters (`source` allowlist: `codex\|claude\|kimi\|antigravity`; `model` passed through `modelBucket()`; bounds `0 <= tokens <= 1e12`). |
| `sync_quota_hourly` | `account_id`, `device_id`, `provider_id`, `window_id`, `hour_bucket`, `used_percent`, `remaining_value`, `unit`, `resets_at`, `updated_at` | Optional hourly downsampled quota/balance snapshots (`0 <= used_percent <= 100`; account suffixes stripped). |

### Multi-Device Deduplication Semantics

- **Within one device (`POST /v1/sync/push`)**: Rows are keyed by `(account_id, device_id, utc_date, source, model, session_hash)`. Re-pushes retain `MAX(existing, incoming)` on `total_tokens` (and the richer breakdown on ties), so log rotation or partial rescans never erase prior readings.
- **Across devices (`GET /v1/sync/pull` & `POST /v1/sync/leaderboard/publish`)**: Each local session key is hashed with the account ID (`SHA-256("aiud-sync-session:v1:" + accountId + ":" + source + ":" + utcDate + ":" + key).slice(0, 32)`).
  - A **mirrored session** synced between two machines shares the same `(utc_date, source, model, session_hash)` and is deduplicated via `ROW_NUMBER() ... ORDER BY total_tokens DESC` so only the largest reading counts.
  - **Distinct sessions** on different machines produce distinct `session_hash` digests and are summed cleanly.
- **Persistent Leaderboard Identity**: Every `sync_accounts` row has a deterministic server-derived `member_digest`. Publishing via `POST /v1/sync/leaderboard/publish` computes the account's true deduplicated cross-device total directly in D1 and upserts `(room, member_digest, period)` in `league_results`. Switching devices or clearing browser storage never creates duplicate entries.

---

## 4-Channel Passwordless Authentication Modes

AI Usage Dashboard Cloud Sync uses **zero passwords** across four globally + China-friendly channels. Clients discover enabled methods dynamically via `GET /v1/auth/providers`:

```json
{
  "recoveryCode": true,
  "github": false,
  "google": false,
  "emailOtp": false
}
```

### Channel 1: Zero-Friction Sync Recovery Code (Always On — No Email, No Third-Party Dependencies)
Works out-of-the-box anywhere (including mainland China without VPN or email):
1. Device #1 calls `POST /v1/auth/register` with `{ handle, deviceLabel }`.
   - Handle must be 2–24 valid characters (checked against `league_words` moderation table) and unique case-insensitively.
   - The service generates a 150-bit recovery code (`AIUD-XXXXXX-XXXXXX-XXXXXX-XXXXXX-XXXXXX`), stores only its salted PBKDF2-SHA256 hash in D1, issues a 256-bit device bearer token (`aiud_s_...`, stored only as SHA-256), and returns `recoveryCode` **once**.
2. Device #2 calls `POST /v1/auth/link` with `{ handle, recoveryCode, deviceLabel }`.
   - Verified in constant time via PBKDF2-SHA256 + timing-safe comparison.
   - Issues a fresh device session token and immediately pulls merged cloud history.

### Channel 2: GitHub OAuth (Optional)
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

### Channel 3: Google OAuth (Optional)
Enabled automatically when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are configured on the Worker:
1. Create an OAuth 2.0 Web Client in Google Cloud Console with authorized redirect URI `https://<your-worker-host>/v1/auth/google/callback`.
2. Configure Worker secrets:
   ```bash
   wrangler secret put GOOGLE_CLIENT_ID
   wrangler secret put GOOGLE_CLIENT_SECRET
   ```
3. `GET /v1/auth/providers` advertises `"google": true`.
4. `GET /v1/auth/google/start` generates a provider-scoped HMAC-signed single-use state token, enforces loopback-only `callbackUrl`, and redirects to Google requesting minimal OIDC scopes (`openid email profile`).
5. `GET /v1/auth/google/callback` verifies and atomically consumes the state token, exchanges the authorization code at `https://oauth2.googleapis.com/token`, reads `https://openidconnect.googleapis.com/v1/userinfo`, upserts `sync_accounts(provider='google', provider_sub=sub)` (never persisting the email address in D1; only Google `lh*.googleusercontent.com` avatars are retained), and issues a 5-minute single-use handoff code (`aiud_go_...`).
6. The local collector or macOS app exchanges the handoff code via `POST /v1/auth/google/exchange` for a device session token. Subsequent sign-ins from Device #2 automatically link to the existing Google account.

### Channel 4: Email 6-Digit Magic Code / OTP (Optional — China-Friendly)
Works with QQ Mail, 163 Mail, Gmail, and corporate mail without clickable magic links. Enabled automatically when either Resend or a custom mailer webhook is configured on the Worker:

- **Option A — Resend REST API**:
  ```bash
  wrangler secret put RESEND_API_KEY
  wrangler secret put EMAIL_FROM        # e.g. "AI Usage Dashboard <sync@yourdomain.com>"
  wrangler secret put SYNC_PEPPER       # Recommended secret salt for email_hash
  ```
- **Option B — Custom HTTPS Mailer Webhook**:
  ```bash
  wrangler secret put EMAIL_WEBHOOK_URL   # Must be https://...
  wrangler secret put EMAIL_WEBHOOK_TOKEN # Optional Bearer token header
  ```
  The Worker POSTs `{ "to": "...", "code": "123456", "expiresInSeconds": 600, "app": "AI Usage Dashboard" }` with a 10-second timeout.
- **Unconfigured**: `GET /v1/auth/providers` advertises `"emailOtp": false`, and `/v1/auth/email/start` / `/v1/auth/email/verify` return `503 { "error": "Email verification is not configured on this server" }`.

**Privacy & Security Guarantees:**
1. Plaintext email addresses and plaintext 6-digit codes are **never** stored in D1 or `~/.usage-hub/cloud-sync.json`.
2. D1 stores only a salted SHA-256 hash of the normalized lowercase email (`email_hash`) and a per-challenge 128-bit-salted SHA-256 hash of the 6-digit code (`code_hash`).
3. Challenges expire after **10 minutes (`600s`)**, allow at most **5 verification attempts** before automatic lockout/invalidation (`429`), use constant-time comparison, and enforce both per-IP and per-email rate limits.
4. On first sign-in, a requested valid `handle` is moderated via `league_words` (or safely derived and deduplicated from the email local-part if omitted). On Device #2, verifying the same email automatically resolves to the existing `sync_accounts(provider='email', provider_sub=email_hash)` row, registers Device #2, and pulls merged history immediately.

---

## D1 Deployment Guide

Apply the additive migration after `schema.sql` and `circles.sql`:

```bash
wrangler d1 execute ai-usage-league --remote --file=league/schema.sql
wrangler d1 execute ai-usage-league --remote --file=league/circles.sql
wrangler d1 execute ai-usage-league --remote --file=league/sync.sql
```

`league/sync.sql` is idempotent (`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`) and safe to re-apply during upgrades. The Worker's daily `scheduled` cron automatically prunes expired `sync_sessions`, `sync_oauth_states`, `sync_oauth_handoffs`, and `sync_email_otps`.

> **Upgrading from an early Wave 1 D1 database**: If `sync_accounts` was created before `google` and `email` were added to its `CHECK(provider IN (...))` constraint, recreate/migrate `sync_accounts` in D1 with the updated constraint before enabling Google OAuth or Email OTP.

---

## Local Collector Loopback API (`/api/cloud-sync/*`)

Credentials and cached merged cloud rows are stored locally in `~/.usage-hub/cloud-sync.json` with atomic temp-file writes and `0600` permissions.

All `/api/cloud-sync/*` endpoints enforce:
- Loopback peer (`127.0.0.1` / `::1`) and loopback `Host` header
- Loopback `Origin` allowlist + rejection of `Sec-Fetch-Site: cross-site`
- On every `POST`: exact same-origin **or** explicit `X-Usage-Hub-Local: sync` CSRF header
- `GET /api/cloud-sync/status` **never** returns `sessionToken`, `recoveryCode`, email addresses, or OTP codes

### Endpoints

| Method & Path | Request Body | Response |
| --- | --- | --- |
| `GET /api/cloud-sync/status` | — | `{ connected, enabled, origin, handle, provider, avatarUrl, deviceId, deviceLabel, autoSync, autoPublishLeaderboard, lastSyncAt, lastError, devices, mergedSummary }` |
| `GET /api/cloud-sync/providers` | Optional `?origin=...` | `{ origin, recoveryCode, github, google, emailOtp, githubStartUrl, googleStartUrl }` (graceful offline fallback `{ recoveryCode: true, github: false, google: false, emailOtp: false }`) |
| `GET /api/cloud-sync/merged` | — | `{ version: 1, partial: false, rows, summary, connected, devices }` |
| `POST /api/cloud-sync/register` | `{ handle, deviceLabel?, origin? }` | `201 { ok: true, status, recoveryCode }` |
| `POST /api/cloud-sync/link` | `{ handle, recoveryCode, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/github/exchange` | `{ handoffCode, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/google/exchange` | `{ handoffCode, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/email/start` | `{ email, handle?, origin? }` | `200 { ok: true, expiresInSeconds: 600, maskedEmail }` |
| `POST /api/cloud-sync/email/verify` | `{ email, code, handle?, deviceLabel?, origin?, includeQuota? }` | `200 { ok: true, status, pull }` |
| `POST /api/cloud-sync/sync` | `{ publishLeaderboard?, periods?, rooms?, includeDaily?, includeQuota? }` | `200 { ok: true, status, push, pull, publish }` |
| `POST /api/cloud-sync/settings` | `{ autoSync?, autoPublishLeaderboard?, deviceLabel? }` | `200 { ok: true, status }` |
| `POST /api/cloud-sync/disconnect` | `{ deleteCloudAccount? }` | `200 { ok: true, deletedCloudAccount, status }` |

### Wiring into `collector/server.mjs` (3-Line Hook)

```js
// 1. Top-level import in collector/server.mjs:
import { handleCloudSyncRequest } from "./cloud-sync.mjs";

// 2. Inside createServer(...) before the OPTIONS/route checks (or right after the Host/peer check):
if (await handleCloudSyncRequest(request, response, {
  readLocalQuotaHourly: () => (history ? history.recent(24 * 31) : []),
  allowedOrigins: ALLOWED_BROWSER_ORIGINS,
})) return;
```

That's it: `handleCloudSyncRequest` handles `OPTIONS`, `GET`, `HEAD`, and `POST` for `/api/cloud-sync/*`, enforces its own loopback/CSRF guards, and returns `false` for all other routes.
