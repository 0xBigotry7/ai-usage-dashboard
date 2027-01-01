import { label } from '../collector/league/stats.mjs';
import { readJsonBody } from './circles.mjs';
import { codeMail, SUBJECT } from './mail.mjs';
import { blockedWords, refuses } from './names.mjs';
import { renewSharedDays } from './sync-partitions.mjs';

// Counted from the last use, not from the sign-in.
const SESSION_TTL_MS = 90 * 86_400_000;
const SESSION_EXTENSION_INTERVAL_MS = 86_400_000;
const SESSION_ACTIVITY_INTERVAL_MS = 3_600_000;
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const OAUTH_HANDOFF_TTL_MS = 5 * 60_000;
const EMAIL_OTP_TTL_MS = 10 * 60_000;
const EMAIL_OTP_TTL_SECONDS = 600;
const EMAIL_OTP_MAX_ATTEMPTS = 5;
const EMAIL_OTP_RATE_WINDOW_MS = 15 * 60_000;
const EMAIL_OTP_MAX_SENDS_PER_WINDOW = 5;
const OUTBOUND_AUTH_TIMEOUT_MS = 10_000;
// Apps wait 15 seconds in all. After the first time another way to send follows.
// Where none of them sends, a late answer still counts until the second.
const EMAIL_SERVICE_TIMEOUT_MS = 4_000;
const EMAIL_SERVICE_LAST_MS = 12_000;
const PBKDF2_ITERATIONS = 100_000;
const MAX_DEVICES_PER_ACCOUNT = 20;
const MAX_AUTH_BODY_BYTES = 2048;

// Unambiguous Crockford-style base32 alphabet (32 symbols = 5 bits/char).
// 5 groups of 6 characters = 30 symbols = 150 bits of unbiased entropy.
const RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const RECOVERY_GROUPS = 5;
const RECOVERY_GROUP_LEN = 6;
const RECOVERY_CODE_RE = /^AIUD-[23456789A-HJ-NP-Z]{6}(?:-[23456789A-HJ-NP-Z]{6}){4}$/;
const SESSION_TOKEN_RE = /^aiud_s_[a-f0-9]{64}$/;
const HANDOFF_CODE_RE = /^aiud_gh_[a-f0-9]{48}$/;
const GOOGLE_HANDOFF_CODE_RE = /^aiud_go_[a-f0-9]{48}$/;
const GOOGLE_OAUTH_CODE_RE = /^[A-Za-z0-9._~/-]{8,512}$/;
const GOOGLE_SUB_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HEX32_RE = /^[a-f0-9]{32}$/;
const ALLOWED_PLATFORMS = new Set(['darwin', 'linux', 'win32', 'web', 'unknown']);
const GITHUB_AVATAR_RE = /^https:\/\/avatars\.githubusercontent\.com\/u\/(\d{1,16})(?:\?.*)?$/;
const GOOGLE_AVATAR_RE = /^https:\/\/lh\d\.googleusercontent\.com\/(?:a\/|a-\/)?[A-Za-z0-9_=-]{8,256}$/;
const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const EMAIL_OTP_CODE_RE = /^\d{6}$/;
const ANON_ADJECTIVES = [
  'Amber', 'Solar', 'Quiet', 'Swift', 'Crisp', 'Bright', 'Warm', 'Calm',
  'Clear', 'Silver', 'Cobalt', 'Coral', 'Lunar', 'Nordic', 'Cedar', 'Ivory',
];
const ANON_NOUNS = [
  'Ring', 'Orbit', 'Pulse', 'Spark', 'Prism', 'Arc', 'Beam', 'Glow', 'Drift', 'Halo',
];
const LEGACY_ANON_HANDLE_RE = /^Ringer-[a-f0-9]{12}$/;
const FRIENDLY_ANON_HANDLE_RE = new RegExp(
  `^(?:${ANON_ADJECTIVES.join('|')})(?:${ANON_NOUNS.join('|')})-\\d{4}$`,
);
const FORBIDDEN_LABEL_RE = /(?:\/|\\|@|\.local\b|\b(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|eyJ|bearer\s+))/i;

export function isAnonymousHandle(handle) {
  return typeof handle === 'string' && (LEGACY_ANON_HANDLE_RE.test(handle) || FRIENDLY_ANON_HANDLE_RE.test(handle));
}

function randomInt(maxExclusive) {
  const limit = Math.floor(0x1_0000_0000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % maxExclusive;
  }
}

const DUMMY_SALT_HEX = '0123456789abcdef0123456789abcdef';
const DUMMY_HASH_HEX = '0'.repeat(64);
const encoder = new TextEncoder();

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)));
  return toHex(new Uint8Array(digest));
}

export function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) {
    return false;
  }
  if (typeof crypto.subtle?.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function generateRecoveryCode() {
  const total = RECOVERY_GROUPS * RECOVERY_GROUP_LEN;
  const bytes = new Uint8Array(total);
  crypto.getRandomValues(bytes);
  const groups = [];
  for (let g = 0; g < RECOVERY_GROUPS; g += 1) {
    let chunk = '';
    for (let i = 0; i < RECOVERY_GROUP_LEN; i += 1) {
      chunk += RECOVERY_ALPHABET[bytes[g * RECOVERY_GROUP_LEN + i] & 31];
    }
    groups.push(chunk);
  }
  return `AIUD-${groups.join('-')}`;
}

export function normalizeRecoveryCode(raw) {
  if (typeof raw !== 'string' || raw.length > 80) return null;
  const cleaned = raw.trim().toUpperCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  return RECOVERY_CODE_RE.test(cleaned) ? cleaned : null;
}

export async function hashRecoveryCode(normalizedCode, saltHex) {
  const salt = fromHex(saltHex);
  if (!salt || salt.byteLength < 16) throw new Error('Invalid salt');
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(normalizedCode),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return toHex(new Uint8Array(bits));
}

export async function verifyRecoveryCode(rawCode, saltHex, expectedHashHex) {
  const normalized = normalizeRecoveryCode(rawCode);
  const candidate = normalized ?? 'AIUD-222222-222222-222222-222222-222222';
  const effectiveSalt = typeof saltHex === 'string' && saltHex.length >= 32 ? saltHex : DUMMY_SALT_HEX;
  const derivedHex = await hashRecoveryCode(candidate, effectiveSalt);
  const derivedBytes = fromHex(derivedHex);
  const expectedBytes = fromHex(typeof expectedHashHex === 'string' && expectedHashHex.length === 64 ? expectedHashHex : DUMMY_HASH_HEX);
  const matched = Boolean(derivedBytes && expectedBytes && timingSafeEqualBytes(derivedBytes, expectedBytes));
  return Boolean(normalized && saltHex && expectedHashHex && matched);
}

export function validateHandle(raw) {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const normalized = label(raw);
  if (!normalized) return null;
  const chars = [...normalized].length;
  if (chars < 2 || chars > 24) return null;
  return normalized;
}

export function sanitizeDeviceLabel(raw) {
  if (raw === undefined || raw === null || raw === '') return 'My Device';
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Default_Ignorable_Code_Point}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || [...cleaned].length > 48) return null;
  if (FORBIDDEN_LABEL_RE.test(cleaned)) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.'’()+-]*$/u.test(cleaned)) return null;
  return cleaned;
}

export function sanitizePlatform(raw) {
  if (raw === undefined || raw === null || raw === '') return 'unknown';
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  return ALLOWED_PLATFORMS.has(lower) ? lower : null;
}

export function sanitizeAvatarUrl(raw) {
  if (typeof raw !== 'string') return null;
  const match = GITHUB_AVATAR_RE.exec(raw.trim());
  return match ? `https://avatars.githubusercontent.com/u/${match[1]}` : null;
}

export function sanitizeGoogleAvatarUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length > 320 || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('..')) {
    return null;
  }
  return GOOGLE_AVATAR_RE.test(trimmed) ? trimmed : null;
}

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254 || /[\r\n\t\s<>]/.test(trimmed)) return null;
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) return null;
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (local.length > 64 || domain.length < 3 || domain.length > 253) return null;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (!EMAIL_LOCAL_RE.test(local)) return null;
  const labels = domain.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((part) => EMAIL_DOMAIN_LABEL_RE.test(part))) return null;
  if (!EMAIL_TLD_RE.test(labels[labels.length - 1])) return null;
  return `${local}@${domain}`;
}

export function maskEmail(normalizedEmail) {
  const normalized = normalizeEmail(normalizedEmail);
  if (!normalized) return null;
  const [local, domain] = normalized.split('@');
  if (local.length === 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  const stars = '*'.repeat(Math.min(4, local.length - 2));
  return `${local[0]}${stars}${local[local.length - 1]}@${domain}`;
}

export async function deriveEmailHash(normalizedEmail, env = {}) {
  const salt =
    typeof env?.EMAIL_OTP_SALT === 'string' && env.EMAIL_OTP_SALT
      ? env.EMAIL_OTP_SALT
      : typeof env?.SYNC_PEPPER === 'string'
        ? env.SYNC_PEPPER
        : '';
  return sha256Hex(`aiud-email-id:v1:${salt}:${normalizedEmail}`);
}

export function generateEmailOtpCode() {
  // Rejection sampling over uint32 guarantees unbiased uniform codes in [000000, 999999].
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % 1_000_000).padStart(6, '0');
    }
  }
}

export function normalizeEmailOtpCode(raw) {
  if (typeof raw !== 'string' || raw.length > 24) return null;
  const cleaned = raw.trim().replace(/[\s-]+/g, '');
  return EMAIL_OTP_CODE_RE.test(cleaned) ? cleaned : null;
}

export async function hashEmailOtpCode(sixDigitCode, codeSalt, emailHash) {
  return sha256Hex(`aiud-email-otp:v1:${codeSalt}:${emailHash}:${sixDigitCode}`);
}

function isValidEmailWebhookUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 512) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  return parsed.protocol === 'https:';
}

export function isValidLoopbackCallbackUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 512) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return false;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase())) return false;
  const port = Number(parsed.port);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 && parsed.pathname.startsWith('/');
}

// An address from the Worker's settings. Without one, or with anything but a
// plain https origin, each request keeps the host it came to.
export function fixedOrigin(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' && url.href === `${url.origin}/` ? url.origin : null;
  } catch {
    return null;
  }
}

function allowedKeysOnly(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

async function hmacSign(secret, payload, provider = 'github') {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`aiud-oauth-state:v1:${provider}:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

async function createSignedState(secret, now, provider = 'github') {
  const payload = toBase64Url(encoder.encode(JSON.stringify({ p: provider, n: randomHex(24), t: now })));
  const sig = await hmacSign(secret, payload, provider);
  return `${payload}.${sig}`;
}

async function verifySignedState(secret, state, now, provider = 'github') {
  if (typeof state !== 'string' || state.length > 512) return false;
  const parts = state.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = await hmacSign(secret, payload, provider);
  const sigBytes = fromBase64Url(sig);
  const expectedBytes = fromBase64Url(expected);
  if (!sigBytes || !expectedBytes || !timingSafeEqualBytes(sigBytes, expectedBytes)) return false;
  const decoded = fromBase64Url(payload);
  if (!decoded) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decoded));
    return (
      parsed?.p === provider &&
      Number.isSafeInteger(parsed?.t) &&
      now >= parsed.t - 60_000 &&
      now <= parsed.t + OAUTH_STATE_TTL_MS
    );
  } catch {
    return false;
  }
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function oauthHandoffPage(handle, handoffCode) {
  const safeHandle = escapeHtml(handle);
  const safeCode = escapeHtml(handoffCode);
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>BurnRings · Cloud Sync</title><style>` +
      `body{margin:0;background:#0d1424;color:#eef4ff;font:16px/1.6 system-ui;padding:8vh 24px}` +
      `main{max-width:560px;margin:0 auto;background:#131d33;border:1px solid #2a3958;border-radius:14px;padding:28px}` +
      `code{display:block;padding:12px 14px;background:#0a1020;border-radius:10px;word-break:break-all;color:#9ef2db;font:14px/1.5 ui-monospace,monospace}` +
      `h1{margin:0 0 8px;font-size:24px}p{color:#bcc9df;margin:10px 0}</style><main>` +
      `<h1>Signed in as @${safeHandle}</h1>` +
      `<p>Paste this one-time handoff code into BurnRings within 5 minutes to connect this device:</p>` +
      `<code>${safeCode}</code>` +
      `<p>Your account starts with an anonymous alias for privacy. Once linked, you can switch to your account username or pick a custom display name in BurnRings Settings.</p>` +
      `<p>You can close this tab after linking.</p></main></html>`,
    {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    },
  );
}

// The app waits for an answer while the browser is open. "No" is one too.
function refusedSignIn(callbackUrl, provider, reply) {
  if (!callbackUrl || !isValidLoopbackCallbackUrl(callbackUrl)) {
    return reply({ error: 'The sign-in was refused' }, 403);
  }
  const target = new URL(callbackUrl);
  target.searchParams.set('error', 'access_denied');
  target.searchParams.set('provider', provider);
  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function publicAccount(row) {
  return {
    id: row.id,
    handle: row.handle,
    provider: row.provider,
    avatarUrl: row.avatar_url ?? null,
    suggestedHandle: row.provider_handle ?? null,
    handleCustom: row.handle_custom === 1,
    createdAt: row.created_at,
  };
}

// The stored time is up to an hour old. The device that asks is here now.
function publicDevice(row, currentDevice) {
  return {
    id: row.id,
    label: row.label,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.id === currentDevice.id ? currentDevice.lastSeenAt : row.last_seen_at,
    current: row.id === currentDevice.id,
  };
}

export async function deriveMemberDigest(accountId, env = {}) {
  const pepper = typeof env?.SYNC_PEPPER === 'string' ? env.SYNC_PEPPER : '';
  return sha256Hex(`aiud-sync-member:v1:${accountId}:${pepper}`);
}

export function extractBearerSession(req) {
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  return SESSION_TOKEN_RE.test(token) ? token : null;
}

// Moves the end of a session at most once a day. The conditions are part of the
// write, so a session that expired or was removed in the meantime stays gone.
async function extendSession(db, tokenHash, expiresAt, now) {
  const next = now + SESSION_TTL_MS;
  const due = next - SESSION_EXTENSION_INTERVAL_MS;
  if (expiresAt > due) return expiresAt;
  const extended = await db
    .prepare('UPDATE sync_sessions SET expires_at = ? WHERE token_hash = ? AND expires_at > ? AND expires_at <= ? RETURNING expires_at')
    .bind(next, tokenHash, now, due)
    .first();
  // Without a row, another request was faster: it extended or ended the session.
  const row = extended ?? await db
    .prepare('SELECT expires_at FROM sync_sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(tokenHash, now)
    .first();
  return row?.expires_at ?? null;
}

// For every successful answer to a request with a session, unless the request
// ended that session. A header, because released clients ignore it.
export function sessionHeaders(session) {
  return { 'X-Session-Expires-At': String(session.expiresAt) };
}

export async function authenticateSession(req, db, now, checkBudget) {
  const token = extractBearerSession(req);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT
         s.token_hash, s.account_id, s.device_id, s.expires_at, s.last_used_at,
         a.handle, a.provider, a.provider_sub, a.provider_handle, a.handle_custom, a.avatar_url, a.member_digest, a.created_at AS account_created_at,
         d.label AS device_label, d.platform AS device_platform, d.created_at AS device_created_at, d.last_seen_at AS device_last_seen_at
       FROM sync_sessions s
       JOIN sync_accounts a ON a.id = s.account_id
       JOIN sync_devices d ON d.id = s.device_id AND d.account_id = s.account_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(tokenHash, now)
    .first();
  if (!row) return null;
  await checkBudget?.(row.account_id, row.device_id);
  const expiresAt = await extendSession(db, tokenHash, row.expires_at, now);
  if (expiresAt === null) return null;
  // A history import can span many batches. Check expiry on every request,
  // but only persist activity once per interval, even for concurrent batches.
  const cutoff = now - SESSION_ACTIVITY_INTERVAL_MS;
  if (row.last_used_at <= cutoff) {
    await db.batch([
      db.prepare('UPDATE sync_sessions SET last_used_at = ? WHERE token_hash = ? AND last_used_at <= ?')
        .bind(now, tokenHash, cutoff),
      db.prepare('UPDATE sync_devices SET last_seen_at = ? WHERE id = ? AND account_id = ? AND last_seen_at <= ?')
        .bind(now, row.device_id, row.account_id, cutoff),
    ]);
  }
  const resolvedHandle = ['github', 'google'].includes(row.provider)
    ? await oauthHandle(db, row.account_id, row.handle, row.handle_custom, now)
    : row.handle;
  return {
    tokenHash,
    account: {
      id: row.account_id,
      handle: resolvedHandle,
      provider: row.provider,
      providerSub: row.provider_sub ?? null,
      suggestedHandle: row.provider_handle ?? null,
      handleCustom: row.handle_custom === 1,
      avatarUrl: row.avatar_url ?? null,
      memberDigest: row.member_digest,
      createdAt: row.account_created_at,
    },
    device: {
      id: row.device_id,
      label: row.device_label,
      platform: row.device_platform,
      createdAt: row.device_created_at,
      lastSeenAt: now,
    },
    expiresAt,
  };
}

// Identity providers authenticate the account. Their profile fields and stable
// identifiers must never become a public Open League name by default.
async function sanitizeSuggestedHandle(raw, db, now) {
  const candidate = validateHandle(raw);
  if (!candidate) return null;
  const words = await blockedWords(db, now);
  return refuses(candidate, words) ? null : candidate;
}

async function anonymousHandle(db, now) {
  const words = await blockedWords(db, now);
  for (let i = 0; i < 12; i += 1) {
    const adj = ANON_ADJECTIVES[randomInt(ANON_ADJECTIVES.length)];
    const noun = ANON_NOUNS[randomInt(ANON_NOUNS.length)];
    const num = 1000 + randomInt(9000);
    const handle = `${adj}${noun}-${num}`;
    if (refuses(handle, words)) continue;
    const [takenAccount, takenOpen] = await db.batch([
      db.prepare('SELECT 1 FROM sync_accounts WHERE handle = ?').bind(handle),
      db.prepare("SELECT 1 FROM league_members WHERE room = 'open' AND alias = ?").bind(handle),
    ]);
    if (takenAccount.results.length === 0 && takenOpen.results.length === 0) return handle;
  }
  throw new Error('Could not reserve an anonymous handle');
}

// Older OAuth sign-ins automatically used a name, login or email prefix.
// Replace that default once for uncustomized rows (handle_custom = 0), including
// sessions issued before the upgrade, while preserving handles the owner later chose.
async function oauthHandle(db, id, handle, handleCustom, now) {
  if (handleCustom === 1 || handleCustom === true) return handle;
  if (isAnonymousHandle(handle)) return handle;
  const next = await anonymousHandle(db, now);
  const updated = await db.prepare(
    'UPDATE sync_accounts SET handle = ?, updated_at = ? WHERE id = ? AND handle = ? AND handle_custom = 0 RETURNING handle',
  ).bind(next, now, id, handle).first();
  if (updated) return updated.handle;
  const current = await db.prepare('SELECT handle FROM sync_accounts WHERE id = ?').bind(id).first();
  if (!current) throw new Error('Account no longer available');
  return current.handle;
}

// Cloudflare Email Service: the binding EMAIL and the address that it sends from.
function emailServiceSender(env) {
  return typeof env?.EMAIL?.send === 'function' ? normalizeEmail(env.EMAIL_SENDER) : null;
}

async function sendWithEmailService({ from, to, code, expiresInSeconds, env }) {
  try {
    await env.EMAIL.send({
      from: { email: from, name: 'BurnRings' },
      to,
      subject: SUBJECT,
      ...codeMail(code, expiresInSeconds),
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return { ok: true };
  } catch (error) {
    // Only the code of the error: its text can repeat the address.
    const reason = /^E_[A-Z_]{1,60}$/.test(error?.code) ? error.code : 'an error without a code';
    console.warn(`Email Service did not take a mail: ${reason}`);
    return { ok: false };
  }
}

// Undefined when the answer takes longer.
async function within(ms, answer) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

// It refuses a mail for many reasons, above all the daily limit of a new
// account. Each of them leads to the other ways to send.
async function deliverEmailOtp(mail) {
  const from = emailServiceSender(mail.env);
  if (!from) return deliverEmailOtpOtherwise(mail);
  const started = Date.now();
  const answer = sendWithEmailService({ ...mail, from });
  const inTime = await within(EMAIL_SERVICE_TIMEOUT_MS, answer);
  if (inTime?.ok) return inTime;
  if (!inTime) console.warn('Email Service has not answered in time');
  const other = await deliverEmailOtpOtherwise(mail).catch(() => null);
  if (other?.ok) return { ok: true };
  // A mail on its way must not arrive with a code that is refused.
  const last = await within(Math.max(0, started + EMAIL_SERVICE_LAST_MS - Date.now()), answer);
  return last ?? { ok: false };
}

async function deliverEmailOtpOtherwise({ to, code, expiresInSeconds, env, fetchImpl, sendEmail }) {
  const customSender = typeof sendEmail === 'function' ? sendEmail : typeof env?.SEND_EMAIL === 'function' ? env.SEND_EMAIL : null;
  if (customSender) {
    const res = await customSender({
      to,
      code,
      expiresInSeconds,
      app: 'BurnRings',
    });
    if (res === false) return { ok: false };
    return { ok: true };
  }

  const resendKey = typeof env?.RESEND_API_KEY === 'string' ? env.RESEND_API_KEY.trim() : '';
  const emailFrom = typeof env?.EMAIL_FROM === 'string' ? env.EMAIL_FROM.trim() : '';
  if (resendKey && emailFrom) {
    const resp = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(OUTBOUND_AUTH_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
      },
      body: JSON.stringify({
        from: emailFrom,
        to: [to],
        subject: `${code} is your BurnRings verification code / 验证码`,
        ...codeMail(code, expiresInSeconds),
      }),
    });
    return { ok: Boolean(resp?.ok) };
  }

  const webhookUrl = typeof env?.EMAIL_WEBHOOK_URL === 'string' ? env.EMAIL_WEBHOOK_URL.trim() : '';
  if (isValidEmailWebhookUrl(webhookUrl)) {
    const webhookToken = typeof env?.EMAIL_WEBHOOK_TOKEN === 'string' ? env.EMAIL_WEBHOOK_TOKEN.trim() : '';
    const resp = await fetchImpl(webhookUrl, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(OUTBOUND_AUTH_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
        ...(webhookToken ? { Authorization: `Bearer ${webhookToken}` } : {}),
      },
      body: JSON.stringify({
        to,
        code,
        expiresInSeconds,
        app: 'BurnRings',
      }),
    });
    return { ok: Boolean(resp?.ok) };
  }

  return { ok: false, unconfigured: true };
}

async function handleOAuthExchange({ req, db, now, reply, provider, handoffRegex }) {
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
  if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['handoffCode', 'deviceLabel', 'platform']))) {
    return reply({ error: 'Invalid exchange payload' }, 400);
  }
  const { handoffCode } = parsed.value;
  if (typeof handoffCode !== 'string' || !handoffRegex.test(handoffCode)) {
    return reply({ error: 'Invalid handoff code' }, 401);
  }
  const codeHash = await sha256Hex(handoffCode);
  const handoff = await db
    .prepare('DELETE FROM sync_oauth_handoffs WHERE code_hash = ? AND expires_at > ? RETURNING account_id, device_label, platform')
    .bind(codeHash, now)
    .first();
  if (!handoff) return reply({ error: 'Invalid or expired handoff code' }, 401);

  const deviceLabel =
    parsed.value.deviceLabel !== undefined
      ? sanitizeDeviceLabel(parsed.value.deviceLabel)
      : handoff.device_label;
  const platform =
    parsed.value.platform !== undefined
      ? sanitizePlatform(parsed.value.platform)
      : handoff.platform;
  if (!deviceLabel || !platform) return reply({ error: 'Invalid device metadata' }, 400);

  const accountRow = await db
    .prepare('SELECT id, handle, provider, provider_handle, handle_custom, avatar_url, created_at FROM sync_accounts WHERE id = ? AND provider = ?')
    .bind(handoff.account_id, provider)
    .first();
  if (!accountRow) return reply({ error: 'Account not found' }, 404);
  accountRow.handle = await oauthHandle(db, accountRow.id, accountRow.handle, accountRow.handle_custom, now);

  const issued = await issueDeviceSession(db, accountRow.id, deviceLabel, platform, now);
  if (issued.error) return reply({ error: issued.error }, issued.status);

  return reply({
    account: publicAccount(accountRow),
    device: issued.device,
    deviceId: issued.deviceId,
    sessionToken: issued.sessionToken,
    expiresAt: issued.expiresAt,
  });
}

async function issueDeviceSession(db, accountId, deviceLabel, platform, now) {
  // D1 batches are atomic. Clean up old logouts and expired sessions, enforce
  // the live-device limit and issue a token only if this device was inserted.
  // Historical usage belongs to the account and survives device removal.
  const deviceId = randomHex(16);
  const sessionToken = `aiud_s_${randomHex(32)}`;
  const tokenHash = await sha256Hex(sessionToken);
  const expiresAt = now + SESSION_TTL_MS;
  const [, inserted] = await db.batch([
    db.prepare(`DELETE FROM sync_devices WHERE account_id = ? AND NOT EXISTS (
      SELECT 1 FROM sync_sessions WHERE device_id = sync_devices.id AND expires_at > ?
    )`).bind(accountId, now),
    db.prepare(`INSERT INTO sync_devices(id, account_id, label, platform, created_at, last_seen_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM sync_devices WHERE account_id = ?) < ?
      RETURNING id`).bind(deviceId, accountId, deviceLabel, platform, now, now, accountId, MAX_DEVICES_PER_ACCOUNT),
    db.prepare(`INSERT INTO sync_sessions(token_hash, account_id, device_id, created_at, expires_at, last_used_at)
      SELECT ?, account_id, id, ?, ?, ? FROM sync_devices WHERE id = ? AND account_id = ?`)
      .bind(tokenHash, now, expiresAt, now, deviceId, accountId),
  ]);
  if (!inserted.results.length) {
    return { error: 'Device limit reached. Remove an old device first.', status: 409 };
  }
  return {
    device: { id: deviceId, label: deviceLabel, platform, createdAt: now, lastSeenAt: now },
    deviceId,
    sessionToken,
    expiresAt,
  };
}

export async function handleAuthRequest({ req, url, env, db, now, reply, fetchImpl = fetch, sendEmail = null }) {
  const path = url.pathname.slice('/v1/auth/'.length);
  const githubClientId = typeof env?.GITHUB_CLIENT_ID === 'string' ? env.GITHUB_CLIENT_ID.trim() : '';
  const githubClientSecret = typeof env?.GITHUB_CLIENT_SECRET === 'string' ? env.GITHUB_CLIENT_SECRET.trim() : '';
  const googleClientId = typeof env?.GOOGLE_CLIENT_ID === 'string' ? env.GOOGLE_CLIENT_ID.trim() : '';
  const googleClientSecret = typeof env?.GOOGLE_CLIENT_SECRET === 'string' ? env.GOOGLE_CLIENT_SECRET.trim() : '';
  // Where GitHub and Google send the browser back to, whichever host the app used.
  // The callbacks below name their own host instead: that is the address the
  // sign-in was started with, also if this setting has changed in the meantime.
  const returnOrigin = fixedOrigin(env?.SIGN_IN_ORIGIN) ?? url.origin;
  const githubEnabled = Boolean(githubClientId && githubClientSecret);
  const googleEnabled = Boolean(googleClientId && googleClientSecret);
  const emailOtpEnabled = Boolean(
    typeof sendEmail === 'function' ||
      emailServiceSender(env) ||
      typeof env?.SEND_EMAIL === 'function' ||
      (typeof env?.RESEND_API_KEY === 'string' &&
        env.RESEND_API_KEY.trim() &&
        typeof env?.EMAIL_FROM === 'string' &&
        env.EMAIL_FROM.trim()) ||
      (typeof env?.EMAIL_WEBHOOK_URL === 'string' && isValidEmailWebhookUrl(env.EMAIL_WEBHOOK_URL.trim())),
  );

  if (path === 'providers') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    return reply({
      recoveryCode: true,
      github: githubEnabled,
      google: googleEnabled,
      emailOtp: emailOtpEnabled,
    });
  }

  if (path === 'register') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['handle', 'deviceLabel', 'platform']))) {
      return reply({ error: 'Invalid registration payload' }, 400);
    }
    const handle = validateHandle(parsed.value.handle);
    if (!handle) return reply({ error: 'Handle must be 2 to 24 valid characters' }, 400);
    const deviceLabel = sanitizeDeviceLabel(parsed.value.deviceLabel);
    if (!deviceLabel) return reply({ error: 'Invalid device label' }, 400);
    const platform = sanitizePlatform(parsed.value.platform);
    if (!platform) return reply({ error: 'Invalid platform' }, 400);

    const words = await blockedWords(db, now);
    if (refuses(handle, words)) return reply({ error: 'Handle not allowed' }, 422);

    const taken = await db.prepare('SELECT 1 FROM sync_accounts WHERE handle = ?').bind(handle).first();
    if (taken) return reply({ error: 'Handle already taken' }, 409);

    const accountId = randomHex(16);
    const deviceId = randomHex(16);
    const memberDigest = await deriveMemberDigest(accountId, env);
    const recoveryCode = generateRecoveryCode();
    const recoverySalt = randomHex(16);
    const recoveryHash = await hashRecoveryCode(recoveryCode, recoverySalt);
    const sessionToken = `aiud_s_${randomHex(32)}`;
    const tokenHash = await sha256Hex(sessionToken);
    const expiresAt = now + SESSION_TTL_MS;

    await db.batch([
      db
        .prepare(
          `INSERT INTO sync_accounts(
             id, handle, provider, provider_sub, provider_handle, handle_custom, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at
           ) VALUES(?, ?, 'recovery', NULL, NULL, 1, NULL, ?, ?, ?, ?, ?)`,
        )
        .bind(accountId, handle, recoveryHash, recoverySalt, memberDigest, now, now),
      db
        .prepare('INSERT INTO sync_devices(id, account_id, label, platform, created_at, last_seen_at) VALUES(?,?,?,?,?,?)')
        .bind(deviceId, accountId, deviceLabel, platform, now, now),
      db
        .prepare('INSERT INTO sync_sessions(token_hash, account_id, device_id, created_at, expires_at, last_used_at) VALUES(?,?,?,?,?,?)')
        .bind(tokenHash, accountId, deviceId, now, expiresAt, now),
    ]);

    return reply(
      {
        account: {
          id: accountId,
          handle,
          provider: 'recovery',
          avatarUrl: null,
          suggestedHandle: null,
          handleCustom: true,
          createdAt: now,
        },
        device: { id: deviceId, label: deviceLabel, platform, createdAt: now, lastSeenAt: now },
        deviceId,
        sessionToken,
        expiresAt,
        recoveryCode,
      },
      201,
    );
  }

  if (path === 'link') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['handle', 'recoveryCode', 'deviceLabel', 'platform']))) {
      return reply({ error: 'Invalid link payload' }, 400);
    }
    const handle = validateHandle(parsed.value.handle);
    const deviceLabel = sanitizeDeviceLabel(parsed.value.deviceLabel);
    const platform = sanitizePlatform(parsed.value.platform);
    if (!handle || !deviceLabel || !platform || typeof parsed.value.recoveryCode !== 'string') {
      return reply({ error: 'Invalid handle, recovery code, or device details' }, 400);
    }

    const accountRow = await db
      .prepare('SELECT id, handle, provider, provider_handle, handle_custom, avatar_url, recovery_hash, recovery_salt, created_at FROM sync_accounts WHERE handle = ?')
      .bind(handle)
      .first();

    const verified = await verifyRecoveryCode(
      parsed.value.recoveryCode,
      accountRow?.recovery_salt ?? null,
      accountRow?.recovery_hash ?? null,
    );
    if (!accountRow || !verified) {
      return reply({ error: 'Invalid handle or recovery code' }, 401);
    }

    const issued = await issueDeviceSession(db, accountRow.id, deviceLabel, platform, now);
    if (issued.error) return reply({ error: issued.error }, issued.status);

    return reply({
      account: publicAccount(accountRow),
      device: issued.device,
      deviceId: issued.deviceId,
      sessionToken: issued.sessionToken,
      expiresAt: issued.expiresAt,
    });
  }

  if (path === 'github/start') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    if (!githubEnabled) return reply({ error: 'GitHub OAuth not configured' }, 501);

    const deviceLabel = sanitizeDeviceLabel(url.searchParams.get('deviceLabel') ?? undefined);
    const platform = sanitizePlatform(url.searchParams.get('platform') ?? undefined);
    const callbackUrl = url.searchParams.get('callbackUrl');
    if (!deviceLabel || !platform) return reply({ error: 'Invalid device metadata' }, 400);
    if (callbackUrl && !isValidLoopbackCallbackUrl(callbackUrl)) {
      return reply({ error: 'Invalid loopback callback URL' }, 400);
    }

    const state = await createSignedState(githubClientSecret, now, 'github');
    const stateHash = await sha256Hex(state);
    await db
      .prepare('INSERT INTO sync_oauth_states(state_hash, device_label, platform, callback_url, created_at, expires_at) VALUES(?,?,?,?,?,?)')
      .bind(stateHash, deviceLabel, platform, callbackUrl || null, now, now + OAUTH_STATE_TTL_MS)
      .run();

    const redirectUri = `${returnOrigin}/v1/auth/github/callback`;
    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', githubClientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('scope', 'read:user');
    authorizeUrl.searchParams.set('state', state);

    return new Response(null, {
      status: 302,
      headers: {
        Location: authorizeUrl.toString(),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  if (path === 'github/callback') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    if (!githubEnabled) return reply({ error: 'GitHub OAuth not configured' }, 501);

    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const refused = url.searchParams.has('error');
    if ((!refused && !/^[A-Za-z0-9_-]{8,256}$/.test(code)) || !(await verifySignedState(githubClientSecret, state, now, 'github'))) {
      return reply({ error: 'Invalid or expired OAuth state' }, 400);
    }

    const stateHash = await sha256Hex(state);
    const stateRow = await db
      .prepare('DELETE FROM sync_oauth_states WHERE state_hash = ? AND expires_at > ? RETURNING device_label, platform, callback_url')
      .bind(stateHash, now)
      .first();
    if (!stateRow) return reply({ error: 'Invalid or expired OAuth state' }, 400);
    if (refused) return refusedSignIn(stateRow.callback_url, 'github', reply);

    const redirectUri = `${url.origin}/v1/auth/github/callback`;
    let tokenResp;
    try {
      tokenResp = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(OUTBOUND_AUTH_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
        },
        body: JSON.stringify({
          client_id: githubClientId,
          client_secret: githubClientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      });
    } catch {
      return reply({ error: 'GitHub token exchange failed' }, 502);
    }
    if (!tokenResp.ok) return reply({ error: 'GitHub token exchange failed' }, 502);
    const tokenJson = await tokenResp.json().catch(() => null);
    const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token : '';
    if (!accessToken) return reply({ error: 'GitHub access token missing' }, 502);

    let userResp;
    try {
      userResp = await fetchImpl('https://api.github.com/user', {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(OUTBOUND_AUTH_TIMEOUT_MS),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
        },
      });
    } catch {
      return reply({ error: 'GitHub profile fetch failed' }, 502);
    }
    if (!userResp.ok) return reply({ error: 'GitHub profile fetch failed' }, 502);
    const ghUser = await userResp.json().catch(() => null);
    const ghId = Number.isSafeInteger(ghUser?.id) && ghUser.id > 0 ? String(ghUser.id) : null;
    const ghLogin = typeof ghUser?.login === 'string' ? ghUser.login : '';
    if (!ghId || !ghLogin) return reply({ error: 'Invalid GitHub user profile' }, 502);
    const avatarUrl = sanitizeAvatarUrl(ghUser.avatar_url);
    const suggestedHandle = await sanitizeSuggestedHandle(ghLogin, db, now);

    let accountRow = await db
      .prepare("SELECT id, handle, provider, provider_handle, handle_custom, avatar_url, created_at FROM sync_accounts WHERE provider = 'github' AND provider_sub = ?")
      .bind(ghId)
      .first();

    if (accountRow) {
      await db
        .prepare('UPDATE sync_accounts SET avatar_url = ?, provider_handle = ?, updated_at = ? WHERE id = ?')
        .bind(avatarUrl, suggestedHandle, now, accountRow.id)
        .run();
      const handle = await oauthHandle(db, accountRow.id, accountRow.handle, accountRow.handle_custom, now);
      accountRow = { ...accountRow, handle, provider_handle: suggestedHandle, avatar_url: avatarUrl };
    } else {
      const accountId = randomHex(16);
      const handle = await anonymousHandle(db, now);
      const memberDigest = await deriveMemberDigest(accountId, env);
      await db
        .prepare(
          `INSERT INTO sync_accounts(
             id, handle, provider, provider_sub, provider_handle, handle_custom, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at
           ) VALUES(?, ?, 'github', ?, ?, 0, ?, NULL, NULL, ?, ?, ?)`,
        )
        .bind(accountId, handle, ghId, suggestedHandle, avatarUrl, memberDigest, now, now)
        .run();
      accountRow = {
        id: accountId,
        handle,
        provider: 'github',
        provider_handle: suggestedHandle,
        handle_custom: 0,
        avatar_url: avatarUrl,
        created_at: now,
      };
    }

    const handoffCode = `aiud_gh_${randomHex(24)}`;
    const codeHash = await sha256Hex(handoffCode);
    const expiresAt = now + OAUTH_HANDOFF_TTL_MS;
    await db
      .prepare('INSERT INTO sync_oauth_handoffs(code_hash, account_id, device_label, platform, created_at, expires_at) VALUES(?,?,?,?,?,?)')
      .bind(codeHash, accountRow.id, stateRow.device_label, stateRow.platform, now, expiresAt)
      .run();

    if (stateRow.callback_url && isValidLoopbackCallbackUrl(stateRow.callback_url)) {
      const target = new URL(stateRow.callback_url);
      target.searchParams.set('code', handoffCode);
      target.searchParams.set('handle', accountRow.handle);
      target.searchParams.set('provider', 'github');
      return new Response(null, {
        status: 302,
        headers: {
          Location: target.toString(),
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }

    if ((req.headers.get('Accept') || '').includes('application/json')) {
      return reply({
        ok: true,
        handoffCode,
        expiresAt,
        account: publicAccount(accountRow),
      });
    }
    return oauthHandoffPage(accountRow.handle, handoffCode);
  }

  if (path === 'github/exchange') {
    return handleOAuthExchange({
      req,
      db,
      now,
      reply,
      provider: 'github',
      handoffRegex: HANDOFF_CODE_RE,
    });
  }

  if (path === 'google/start') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    if (!googleEnabled) return reply({ error: 'Google OAuth not configured' }, 501);

    const deviceLabel = sanitizeDeviceLabel(url.searchParams.get('deviceLabel') ?? undefined);
    const platform = sanitizePlatform(url.searchParams.get('platform') ?? undefined);
    const callbackUrl = url.searchParams.get('callbackUrl');
    if (!deviceLabel || !platform) return reply({ error: 'Invalid device metadata' }, 400);
    if (callbackUrl && !isValidLoopbackCallbackUrl(callbackUrl)) {
      return reply({ error: 'Invalid loopback callback URL' }, 400);
    }

    const state = await createSignedState(googleClientSecret, now, 'google');
    const stateHash = await sha256Hex(state);
    await db
      .prepare('INSERT INTO sync_oauth_states(state_hash, device_label, platform, callback_url, created_at, expires_at) VALUES(?,?,?,?,?,?)')
      .bind(stateHash, deviceLabel, platform, callbackUrl || null, now, now + OAUTH_STATE_TTL_MS)
      .run();

    const redirectUri = `${returnOrigin}/v1/auth/google/callback`;
    const authorizeUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorizeUrl.searchParams.set('client_id', googleClientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', 'openid profile');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('prompt', 'select_account');

    return new Response(null, {
      status: 302,
      headers: {
        Location: authorizeUrl.toString(),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  if (path === 'google/callback') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    if (!googleEnabled) return reply({ error: 'Google OAuth not configured' }, 501);

    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const refused = url.searchParams.has('error');
    if ((!refused && !GOOGLE_OAUTH_CODE_RE.test(code)) || !(await verifySignedState(googleClientSecret, state, now, 'google'))) {
      return reply({ error: 'Invalid or expired OAuth state' }, 400);
    }

    const stateHash = await sha256Hex(state);
    const stateRow = await db
      .prepare('DELETE FROM sync_oauth_states WHERE state_hash = ? AND expires_at > ? RETURNING device_label, platform, callback_url')
      .bind(stateHash, now)
      .first();
    if (!stateRow) return reply({ error: 'Invalid or expired OAuth state' }, 400);
    if (refused) return refusedSignIn(stateRow.callback_url, 'google', reply);

    const redirectUri = `${url.origin}/v1/auth/google/callback`;
    let tokenResp;
    try {
      tokenResp = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(OUTBOUND_AUTH_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
        },
        body: new URLSearchParams({
          client_id: googleClientId,
          client_secret: googleClientSecret,
          code,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });
    } catch {
      return reply({ error: 'Google token exchange failed' }, 502);
    }
    if (!tokenResp.ok) return reply({ error: 'Google token exchange failed' }, 502);
    const tokenJson = await tokenResp.json().catch(() => null);
    const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token : '';
    if (!accessToken) return reply({ error: 'Google access token missing' }, 502);

    let userResp;
    try {
      userResp = await fetchImpl('https://openidconnect.googleapis.com/v1/userinfo', {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(OUTBOUND_AUTH_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
        },
      });
    } catch {
      return reply({ error: 'Google profile fetch failed' }, 502);
    }
    if (!userResp.ok) return reply({ error: 'Google profile fetch failed' }, 502);
    const gUser = await userResp.json().catch(() => null);
    const googleSub = typeof gUser?.sub === 'string' && GOOGLE_SUB_RE.test(gUser.sub.trim()) ? gUser.sub.trim() : null;
    if (!googleSub) return reply({ error: 'Invalid Google user profile' }, 502);
    const avatarUrl = sanitizeGoogleAvatarUrl(gUser.picture);
    const suggestedHandle = await sanitizeSuggestedHandle(typeof gUser?.name === 'string' ? gUser.name : '', db, now);

    let accountRow = await db
      .prepare("SELECT id, handle, provider, provider_handle, handle_custom, avatar_url, created_at FROM sync_accounts WHERE provider = 'google' AND provider_sub = ?")
      .bind(googleSub)
      .first();

    if (accountRow) {
      await db
        .prepare('UPDATE sync_accounts SET avatar_url = ?, provider_handle = ?, updated_at = ? WHERE id = ?')
        .bind(avatarUrl, suggestedHandle, now, accountRow.id)
        .run();
      const handle = await oauthHandle(db, accountRow.id, accountRow.handle, accountRow.handle_custom, now);
      accountRow = { ...accountRow, handle, provider_handle: suggestedHandle, avatar_url: avatarUrl };
    } else {
      const accountId = randomHex(16);
      const handle = await anonymousHandle(db, now);
      const memberDigest = await deriveMemberDigest(accountId, env);
      await db
        .prepare(
          `INSERT INTO sync_accounts(
             id, handle, provider, provider_sub, provider_handle, handle_custom, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at
           ) VALUES(?, ?, 'google', ?, ?, 0, ?, NULL, NULL, ?, ?, ?)`,
        )
        .bind(accountId, handle, googleSub, suggestedHandle, avatarUrl, memberDigest, now, now)
        .run();
      accountRow = {
        id: accountId,
        handle,
        provider: 'google',
        provider_handle: suggestedHandle,
        handle_custom: 0,
        avatar_url: avatarUrl,
        created_at: now,
      };
    }

    const handoffCode = `aiud_go_${randomHex(24)}`;
    const codeHash = await sha256Hex(handoffCode);
    const expiresAt = now + OAUTH_HANDOFF_TTL_MS;
    await db
      .prepare('INSERT INTO sync_oauth_handoffs(code_hash, account_id, device_label, platform, created_at, expires_at) VALUES(?,?,?,?,?,?)')
      .bind(codeHash, accountRow.id, stateRow.device_label, stateRow.platform, now, expiresAt)
      .run();

    if (stateRow.callback_url && isValidLoopbackCallbackUrl(stateRow.callback_url)) {
      const target = new URL(stateRow.callback_url);
      target.searchParams.set('code', handoffCode);
      target.searchParams.set('handle', accountRow.handle);
      target.searchParams.set('provider', 'google');
      return new Response(null, {
        status: 302,
        headers: {
          Location: target.toString(),
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }

    if ((req.headers.get('Accept') || '').includes('application/json')) {
      return reply({
        ok: true,
        handoffCode,
        expiresAt,
        account: publicAccount(accountRow),
      });
    }
    return oauthHandoffPage(accountRow.handle, handoffCode);
  }

  if (path === 'google/exchange') {
    return handleOAuthExchange({
      req,
      db,
      now,
      reply,
      provider: 'google',
      handoffRegex: GOOGLE_HANDOFF_CODE_RE,
    });
  }

  if (path === 'email/start') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    if (!emailOtpEnabled) {
      return reply({ error: 'Email verification is not configured on this server' }, 503);
    }
    const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['email', 'handle']))) {
      return reply({ error: 'Invalid email verification payload' }, 400);
    }
    const normalizedEmail = normalizeEmail(parsed.value.email);
    if (!normalizedEmail) {
      return reply({ error: 'Please enter a valid email address' }, 400);
    }

    let requestedHandle = null;
    if (parsed.value.handle !== undefined && parsed.value.handle !== null && parsed.value.handle !== '') {
      requestedHandle = validateHandle(parsed.value.handle);
      if (!requestedHandle) return reply({ error: 'Handle must be 2 to 24 valid characters' }, 400);
      const words = await blockedWords(db, now);
      if (refuses(requestedHandle, words)) return reply({ error: 'Handle not allowed' }, 422);
    }

    const emailHash = await deriveEmailHash(normalizedEmail, env);
    if (typeof env?.LIMIT?.limit === 'function') {
      const emailLimit = await env.LIMIT.limit({ key: `email-otp:${emailHash}` });
      if (!emailLimit?.success) {
        return reply({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
      }
    }

    const existingOtp = await db
      .prepare('SELECT send_count, window_started_at FROM sync_email_otps WHERE email_hash = ?')
      .bind(emailHash)
      .first();

    const inRateWindow = Boolean(existingOtp && now - existingOtp.window_started_at < EMAIL_OTP_RATE_WINDOW_MS);
    if (inRateWindow && existingOtp.send_count >= EMAIL_OTP_MAX_SENDS_PER_WINDOW) {
      const retryAfter = Math.max(1, Math.ceil((existingOtp.window_started_at + EMAIL_OTP_RATE_WINDOW_MS - now) / 1000));
      return reply(
        { error: 'Too many verification codes requested. Please wait before trying again.' },
        429,
        { 'Retry-After': String(retryAfter) },
      );
    }

    const code = generateEmailOtpCode();
    const codeSalt = randomHex(16);
    const codeHash = await hashEmailOtpCode(code, codeSalt, emailHash);

    let delivery;
    try {
      delivery = await deliverEmailOtp({
        to: normalizedEmail,
        code,
        expiresInSeconds: EMAIL_OTP_TTL_SECONDS,
        env,
        fetchImpl,
        sendEmail,
      });
    } catch {
      return reply({ error: 'Failed to deliver verification email' }, 502);
    }
    if (delivery?.unconfigured) {
      return reply({ error: 'Email verification is not configured on this server' }, 503);
    }
    if (!delivery?.ok) {
      return reply({ error: 'Failed to deliver verification email' }, 502);
    }

    const nextWindowStart = inRateWindow ? existingOtp.window_started_at : now;
    const nextSendCount = inRateWindow ? existingOtp.send_count + 1 : 1;
    const expiresAt = now + EMAIL_OTP_TTL_MS;

    await db
      .prepare(
        `INSERT INTO sync_email_otps(
           email_hash, code_hash, code_salt, requested_handle, attempts, send_count, window_started_at, last_sent_at, created_at, expires_at
         ) VALUES(?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(email_hash) DO UPDATE SET
           code_hash = excluded.code_hash,
           code_salt = excluded.code_salt,
           requested_handle = excluded.requested_handle,
           attempts = 0,
           send_count = excluded.send_count,
           window_started_at = excluded.window_started_at,
           last_sent_at = excluded.last_sent_at,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .bind(emailHash, codeHash, codeSalt, requestedHandle, nextSendCount, nextWindowStart, now, now, expiresAt)
      .run();

    return reply({
      ok: true,
      expiresInSeconds: EMAIL_OTP_TTL_SECONDS,
    });
  }

  if (path === 'email/verify') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    if (!emailOtpEnabled) {
      return reply({ error: 'Email verification is not configured on this server' }, 503);
    }
    const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['email', 'code', 'handle', 'deviceLabel', 'platform']))) {
      return reply({ error: 'Invalid verification payload' }, 400);
    }
    const normalizedEmail = normalizeEmail(parsed.value.email);
    if (!normalizedEmail) {
      return reply({ error: 'Please enter a valid email address' }, 400);
    }
    const cleanCode = normalizeEmailOtpCode(parsed.value.code);
    if (!cleanCode) {
      return reply({ error: 'Verification code must be 6 digits' }, 400);
    }
    const deviceLabel = sanitizeDeviceLabel(parsed.value.deviceLabel);
    if (!deviceLabel) return reply({ error: 'Invalid device label' }, 400);
    const platform = sanitizePlatform(parsed.value.platform);
    if (!platform) return reply({ error: 'Invalid platform' }, 400);

    const emailHash = await deriveEmailHash(normalizedEmail, env);
    if (typeof env?.LIMIT?.limit === 'function') {
      const verifyLimit = await env.LIMIT.limit({ key: `email-verify:${emailHash}` });
      if (!verifyLimit?.success) {
        return reply({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
      }
    }

    const otpRow = await db
      .prepare('SELECT code_hash, code_salt, requested_handle, attempts, expires_at FROM sync_email_otps WHERE email_hash = ?')
      .bind(emailHash)
      .first();

    const effectiveSalt = typeof otpRow?.code_salt === 'string' && otpRow.code_salt.length >= 32 ? otpRow.code_salt : DUMMY_SALT_HEX;
    const expectedHashHex = typeof otpRow?.code_hash === 'string' && otpRow.code_hash.length === 64 ? otpRow.code_hash : DUMMY_HASH_HEX;
    const candidateHashHex = await hashEmailOtpCode(cleanCode, effectiveSalt, emailHash);
    const candidateBytes = fromHex(candidateHashHex);
    const expectedBytes = fromHex(expectedHashHex);
    const hashMatched = Boolean(candidateBytes && expectedBytes && timingSafeEqualBytes(candidateBytes, expectedBytes));

    if (!otpRow) {
      return reply({ error: 'Invalid or expired verification code' }, 401);
    }
    if (otpRow.attempts >= EMAIL_OTP_MAX_ATTEMPTS && !otpRow.code_hash) {
      return reply(
        { error: 'Too many failed verification attempts. Please request a new code.', locked: true, attemptsRemaining: 0 },
        429,
      );
    }
    if (!otpRow.code_hash || !otpRow.code_salt || otpRow.expires_at <= now) {
      if (otpRow.code_hash) {
        await db
          .prepare('UPDATE sync_email_otps SET code_hash = NULL, code_salt = NULL WHERE email_hash = ? AND expires_at <= ?')
          .bind(emailHash, now)
          .run();
      }
      return reply({ error: 'Invalid or expired verification code' }, 401);
    }

    if (!hashMatched) {
      const updated = await db
        .prepare(
          `UPDATE sync_email_otps
           SET attempts = attempts + 1,
               code_hash = CASE WHEN attempts + 1 >= ? THEN NULL ELSE code_hash END,
               code_salt = CASE WHEN attempts + 1 >= ? THEN NULL ELSE code_salt END
           WHERE email_hash = ? AND code_hash IS NOT NULL AND expires_at > ? AND attempts < ?
           RETURNING attempts`,
        )
        .bind(EMAIL_OTP_MAX_ATTEMPTS, EMAIL_OTP_MAX_ATTEMPTS, emailHash, now, EMAIL_OTP_MAX_ATTEMPTS)
        .first();
      const newAttempts = updated?.attempts ?? EMAIL_OTP_MAX_ATTEMPTS;
      const attemptsRemaining = Math.max(0, EMAIL_OTP_MAX_ATTEMPTS - newAttempts);
      if (newAttempts >= EMAIL_OTP_MAX_ATTEMPTS) {
        return reply(
          { error: 'Too many failed verification attempts. Please request a new code.', locked: true, attemptsRemaining: 0 },
          429,
        );
      }
      return reply({ error: 'Invalid verification code', attemptsRemaining }, 401);
    }

    let accountRow = await db
      .prepare("SELECT id, handle, provider, provider_handle, handle_custom, avatar_url, created_at FROM sync_accounts WHERE provider = 'email' AND provider_sub = ?")
      .bind(emailHash)
      .first();

    let resolvedNewHandle = null;
    let resolvedHandleCustom = 0;
    if (!accountRow) {
      const explicitHandle =
        typeof parsed.value.handle === 'string' && parsed.value.handle.trim()
          ? parsed.value.handle
          : otpRow.requested_handle;
      if (explicitHandle) {
        const cleanHandle = validateHandle(explicitHandle);
        if (!cleanHandle) return reply({ error: 'Handle must be 2 to 24 valid characters' }, 400);
        const words = await blockedWords(db, now);
        if (refuses(cleanHandle, words)) return reply({ error: 'Handle not allowed' }, 422);
        const taken = await db.prepare('SELECT 1 FROM sync_accounts WHERE handle = ?').bind(cleanHandle).first();
        if (taken) return reply({ error: 'Handle already taken' }, 409);
        resolvedNewHandle = cleanHandle;
        resolvedHandleCustom = 1;
      } else {
        resolvedNewHandle = await anonymousHandle(db, now);
      }
    }

    const consumed = await db
      .prepare(
        `UPDATE sync_email_otps
         SET code_hash = NULL, code_salt = NULL, requested_handle = NULL
         WHERE email_hash = ? AND code_hash = ? AND expires_at > ? AND attempts < ?
         RETURNING email_hash`,
      )
      .bind(emailHash, otpRow.code_hash, now, EMAIL_OTP_MAX_ATTEMPTS)
      .first();
    if (!consumed) {
      return reply({ error: 'Invalid or expired verification code' }, 401);
    }

    if (!accountRow) {
      const accountId = randomHex(16);
      const memberDigest = await deriveMemberDigest(accountId, env);
      await db
        .prepare(
          `INSERT INTO sync_accounts(
             id, handle, provider, provider_sub, provider_handle, handle_custom, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at
           ) VALUES(?, ?, 'email', ?, NULL, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .bind(accountId, resolvedNewHandle, emailHash, resolvedHandleCustom, memberDigest, now, now)
        .run();
      accountRow = {
        id: accountId,
        handle: resolvedNewHandle,
        provider: 'email',
        provider_handle: null,
        handle_custom: resolvedHandleCustom,
        avatar_url: null,
        created_at: now,
      };
    } else {
      await db.prepare('UPDATE sync_accounts SET updated_at = ? WHERE id = ?').bind(now, accountRow.id).run();
    }

    const issued = await issueDeviceSession(db, accountRow.id, deviceLabel, platform, now);
    if (issued.error) return reply({ error: issued.error }, issued.status);

    return reply({
      account: publicAccount(accountRow),
      device: issued.device,
      deviceId: issued.deviceId,
      sessionToken: issued.sessionToken,
      expiresAt: issued.expiresAt,
    });
  }

  // Authenticated session endpoints below.
  if (path === 'me') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    const deviceRows = (
      await db
        .prepare('SELECT id, label, platform, created_at, last_seen_at FROM sync_devices WHERE account_id = ? ORDER BY created_at ASC')
        .bind(session.account.id)
        .all()
    ).results;
    return reply({
      account: {
        id: session.account.id,
        handle: session.account.handle,
        provider: session.account.provider,
        avatarUrl: session.account.avatarUrl,
        suggestedHandle: session.account.suggestedHandle,
        handleCustom: session.account.handleCustom,
        createdAt: session.account.createdAt,
      },
      currentDeviceId: session.device.id,
      devices: deviceRows.map((row) => publicDevice(row, session.device)),
    }, 200, sessionHeaders(session));
  }

  if (path === 'handle') {
    if (req.method !== 'PATCH') return reply({ error: 'Method not allowed' }, 405, { Allow: 'PATCH' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['handle', 'useAccountName', 'anonymous']))) {
      return reply({ error: 'Invalid handle update payload' }, 400);
    }
    const wantsAnonymous = parsed.value.anonymous === true;
    const wantsAccountName = parsed.value.useAccountName === true;
    const hasExplicitHandle = parsed.value.handle !== undefined && parsed.value.handle !== null;
    if (Number(wantsAnonymous) + Number(wantsAccountName) + Number(hasExplicitHandle) !== 1) {
      return reply({ error: 'Specify handle, useAccountName, or anonymous' }, 400);
    }

    let nextHandle;
    let nextCustom;
    if (wantsAnonymous) {
      nextHandle = await anonymousHandle(db, now);
      nextCustom = 0;
    } else {
      const rawCandidate = wantsAccountName ? session.account.suggestedHandle : parsed.value.handle;
      if (wantsAccountName && !rawCandidate) {
        return reply({ error: 'No account name available for this sign-in method' }, 400);
      }
      const cleanHandle = validateHandle(rawCandidate);
      if (!cleanHandle) {
        return reply({ error: 'Handle must be 2 to 24 valid characters' }, 400);
      }
      const words = await blockedWords(db, now);
      if (refuses(cleanHandle, words)) {
        return reply({ error: 'Handle not allowed' }, 422);
      }
      const [takenAccount, takenOpen] = await db.batch([
        db.prepare('SELECT id FROM sync_accounts WHERE handle = ? AND id <> ?').bind(cleanHandle, session.account.id),
        db
          .prepare("SELECT member FROM league_members WHERE room = 'open' AND alias = ? AND member <> ?")
          .bind(cleanHandle, session.account.memberDigest),
      ]);
      if (takenAccount.results.length > 0 || takenOpen.results.length > 0) {
        return reply({ error: 'Handle already taken' }, 409);
      }
      nextHandle = cleanHandle;
      nextCustom = 1;
    }

    await db.batch([
      db
        .prepare('UPDATE sync_accounts SET handle = ?, handle_custom = ?, updated_at = ? WHERE id = ?')
        .bind(nextHandle, nextCustom, now, session.account.id),
      db
        .prepare("UPDATE league_members SET alias = ? WHERE room = 'open' AND member = ?")
        .bind(nextHandle, session.account.memberDigest),
    ]);

    return reply({
      ok: true,
      account: {
        id: session.account.id,
        handle: nextHandle,
        provider: session.account.provider,
        avatarUrl: session.account.avatarUrl,
        suggestedHandle: session.account.suggestedHandle,
        handleCustom: nextCustom === 1,
        createdAt: session.account.createdAt,
      },
    }, 200, sessionHeaders(session));
  }

  if (path === 'logout') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    await db.batch([
      renewSharedDays(db, session.account.id, session.device.id),
      db.prepare('DELETE FROM sync_sessions WHERE token_hash = ?').bind(session.tokenHash),
      db.prepare(`DELETE FROM sync_devices WHERE id = ? AND account_id = ? AND NOT EXISTS (
        SELECT 1 FROM sync_sessions WHERE device_id = sync_devices.id AND expires_at > ?
      )`).bind(session.device.id, session.account.id, now),
    ]);
    return reply({ ok: true, loggedOut: true });
  }

  const deviceMatch = /^devices\/([a-f0-9]{32})$/.exec(path);
  if (deviceMatch) {
    if (req.method !== 'DELETE') return reply({ error: 'Method not allowed' }, 405, { Allow: 'DELETE' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    const targetDeviceId = deviceMatch[1];
    if (!HEX32_RE.test(targetDeviceId)) return reply({ error: 'Invalid device id' }, 400);

    const existing = await db
      .prepare('SELECT id FROM sync_devices WHERE id = ? AND account_id = ?')
      .bind(targetDeviceId, session.account.id)
      .first();
    if (!existing) return reply({ error: 'Device not found' }, 404);

    const purgeData = url.searchParams.get('purgeData') === '1';
    const statements = [
      renewSharedDays(db, session.account.id, targetDeviceId),
      db.prepare('DELETE FROM sync_sessions WHERE device_id = ? AND account_id = ?').bind(targetDeviceId, session.account.id),
      db.prepare('DELETE FROM sync_devices WHERE id = ? AND account_id = ?').bind(targetDeviceId, session.account.id),
    ];
    if (purgeData) {
      statements.push(
        db.prepare('DELETE FROM sync_daily_usage WHERE account_id = ? AND device_id = ?').bind(session.account.id, targetDeviceId),
        db.prepare('DELETE FROM sync_quota_hourly WHERE account_id = ? AND device_id = ?').bind(session.account.id, targetDeviceId),
      );
    }
    await db.batch(statements);
    const signedOut = targetDeviceId === session.device.id;
    return reply(
      { ok: true, deletedDeviceId: targetDeviceId, purgedData: purgeData },
      200,
      signedOut ? {} : sessionHeaders(session),
    );
  }

  if (path === 'account') {
    if (req.method !== 'DELETE') return reply({ error: 'Method not allowed' }, 405, { Allow: 'DELETE' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    const { id: accountId, memberDigest, provider, providerSub } = session.account;
    await db.batch([
      db.prepare('DELETE FROM league_results WHERE member = ?').bind(memberDigest),
      db.prepare('DELETE FROM league_members WHERE member = ?').bind(memberDigest),
      db.prepare('DELETE FROM league_rooms WHERE owner = ?').bind(memberDigest),
      db.prepare('DELETE FROM standings WHERE owner = ?').bind(memberDigest),
      // D1 cascades sessions, devices, handoffs, history and partitions.
      // Removing the parent first also avoids generating purge revisions
      // for an account that no longer has any readers.
      db.prepare('DELETE FROM sync_accounts WHERE id = ?').bind(accountId),
    ]);
    if (provider === 'email' && providerSub) {
      try {
        await db.prepare('DELETE FROM sync_email_otps WHERE email_hash = ?').bind(providerSub).run();
      } catch {
        // Legacy DB without sync_email_otps table.
      }
    }
    return reply({ ok: true, deleted: true });
  }

  return reply({ error: 'Not found' }, 404);
}
