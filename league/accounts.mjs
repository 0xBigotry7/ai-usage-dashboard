import { label } from '../collector/league/stats.mjs';
import { readJsonBody } from './circles.mjs';
import { blockedWords, refuses } from './names.mjs';

const SESSION_TTL_MS = 90 * 86_400_000;
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const OAUTH_HANDOFF_TTL_MS = 5 * 60_000;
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
const HEX32_RE = /^[a-f0-9]{32}$/;
const ALLOWED_PLATFORMS = new Set(['darwin', 'linux', 'win32', 'web', 'unknown']);
const GITHUB_AVATAR_RE = /^https:\/\/avatars\.githubusercontent\.com\/u\/(\d{1,16})(?:\?.*)?$/;
const FORBIDDEN_LABEL_RE = /(?:\/|\\|@|\.local\b|\b(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|eyJ|bearer\s+))/i;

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

function allowedKeysOnly(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

async function hmacSign(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`aiud-oauth-state:v1:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

async function createSignedState(secret, now) {
  const payload = toBase64Url(encoder.encode(JSON.stringify({ n: randomHex(24), t: now })));
  const sig = await hmacSign(secret, payload);
  return `${payload}.${sig}`;
}

async function verifySignedState(secret, state, now) {
  if (typeof state !== 'string' || state.length > 512) return false;
  const parts = state.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = await hmacSign(secret, payload);
  const sigBytes = fromBase64Url(sig);
  const expectedBytes = fromBase64Url(expected);
  if (!sigBytes || !expectedBytes || !timingSafeEqualBytes(sigBytes, expectedBytes)) return false;
  const decoded = fromBase64Url(payload);
  if (!decoded) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decoded));
    return Number.isSafeInteger(parsed?.t) && now >= parsed.t - 60_000 && now <= parsed.t + OAUTH_STATE_TTL_MS;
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
      `<title>AI Usage Dashboard · Cloud Sync</title><style>` +
      `body{margin:0;background:#0d1424;color:#eef4ff;font:16px/1.6 system-ui;padding:8vh 24px}` +
      `main{max-width:560px;margin:0 auto;background:#131d33;border:1px solid #2a3958;border-radius:14px;padding:28px}` +
      `code{display:block;padding:12px 14px;background:#0a1020;border-radius:10px;word-break:break-all;color:#9ef2db;font:14px/1.5 ui-monospace,monospace}` +
      `h1{margin:0 0 8px;font-size:24px}p{color:#bcc9df;margin:10px 0}</style><main>` +
      `<h1>Signed in as @${safeHandle}</h1>` +
      `<p>Paste this one-time handoff code into AI Usage Dashboard within 5 minutes to connect this device:</p>` +
      `<code>${safeCode}</code>` +
      `<p>You can close this tab after linking.</p></main></html>`,
    {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    },
  );
}

function publicAccount(row) {
  return {
    id: row.id,
    handle: row.handle,
    provider: row.provider,
    avatarUrl: row.avatar_url ?? null,
    createdAt: row.created_at,
  };
}

function publicDevice(row, currentDeviceId = null) {
  return {
    id: row.id,
    label: row.label,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    ...(currentDeviceId !== null ? { current: row.id === currentDeviceId } : {}),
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

export async function authenticateSession(req, db, now) {
  const token = extractBearerSession(req);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT
         s.token_hash, s.account_id, s.device_id, s.expires_at,
         a.handle, a.provider, a.avatar_url, a.member_digest, a.created_at AS account_created_at,
         d.label AS device_label, d.platform AS device_platform, d.created_at AS device_created_at, d.last_seen_at AS device_last_seen_at
       FROM sync_sessions s
       JOIN sync_accounts a ON a.id = s.account_id
       JOIN sync_devices d ON d.id = s.device_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(tokenHash, now)
    .first();
  if (!row) return null;
  await db.batch([
    db.prepare('UPDATE sync_sessions SET last_used_at = ? WHERE token_hash = ?').bind(now, tokenHash),
    db.prepare('UPDATE sync_devices SET last_seen_at = ? WHERE id = ? AND account_id = ?').bind(now, row.device_id, row.account_id),
  ]);
  return {
    tokenHash,
    account: {
      id: row.account_id,
      handle: row.handle,
      provider: row.provider,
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
    expiresAt: row.expires_at,
  };
}

async function resolveGitHubHandle(db, ghLogin, ghId, now) {
  const words = await blockedWords(db, now);
  const candidates = [];
  const primary = validateHandle(ghLogin);
  if (primary && !refuses(primary, words)) candidates.push(primary);
  const fallback = validateHandle(`gh-${String(ghId).slice(0, 18)}`);
  if (fallback && !refuses(fallback, words)) candidates.push(fallback);
  for (let i = 0; i < 6; i += 1) {
    const suffixed = validateHandle(`${(primary || 'user').slice(0, 17)}-${randomHex(3)}`);
    if (suffixed && !refuses(suffixed, words)) candidates.push(suffixed);
  }
  for (const candidate of candidates) {
    const existing = await db.prepare('SELECT 1 FROM sync_accounts WHERE handle = ?').bind(candidate).first();
    if (!existing) return candidate;
  }
  return `gh-${randomHex(8)}`;
}

async function issueDeviceSession(db, accountId, deviceLabel, platform, now) {
  const countRow = await db
    .prepare('SELECT COUNT(*) AS n FROM sync_devices WHERE account_id = ?')
    .bind(accountId)
    .first();
  if ((countRow?.n ?? 0) >= MAX_DEVICES_PER_ACCOUNT) {
    return { error: 'Device limit reached. Remove an old device first.', status: 409 };
  }
  const deviceId = randomHex(16);
  const sessionToken = `aiud_s_${randomHex(32)}`;
  const tokenHash = await sha256Hex(sessionToken);
  const expiresAt = now + SESSION_TTL_MS;
  await db.batch([
    db
      .prepare('INSERT INTO sync_devices(id, account_id, label, platform, created_at, last_seen_at) VALUES(?,?,?,?,?,?)')
      .bind(deviceId, accountId, deviceLabel, platform, now, now),
    db
      .prepare('INSERT INTO sync_sessions(token_hash, account_id, device_id, created_at, expires_at, last_used_at) VALUES(?,?,?,?,?,?)')
      .bind(tokenHash, accountId, deviceId, now, expiresAt, now),
  ]);
  return {
    device: { id: deviceId, label: deviceLabel, platform, createdAt: now, lastSeenAt: now },
    deviceId,
    sessionToken,
    expiresAt,
  };
}

export async function handleAuthRequest({ req, url, env, db, now, reply, fetchImpl = fetch }) {
  const path = url.pathname.slice('/v1/auth/'.length);
  const githubEnabled = Boolean(env?.GITHUB_CLIENT_ID && env?.GITHUB_CLIENT_SECRET);

  if (path === 'providers') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    return reply({ recoveryCode: true, github: githubEnabled });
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
             id, handle, provider, provider_sub, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at
           ) VALUES(?, ?, 'recovery', NULL, NULL, ?, ?, ?, ?, ?)`,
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
        account: { id: accountId, handle, provider: 'recovery', avatarUrl: null, createdAt: now },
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
      .prepare('SELECT id, handle, provider, avatar_url, recovery_hash, recovery_salt, created_at FROM sync_accounts WHERE handle = ?')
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

    const state = await createSignedState(env.GITHUB_CLIENT_SECRET, now);
    const stateHash = await sha256Hex(state);
    await db
      .prepare('INSERT INTO sync_oauth_states(state_hash, device_label, platform, callback_url, created_at, expires_at) VALUES(?,?,?,?,?,?)')
      .bind(stateHash, deviceLabel, platform, callbackUrl || null, now, now + OAUTH_STATE_TTL_MS)
      .run();

    const redirectUri = `${url.origin}/v1/auth/github/callback`;
    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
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
    if (!/^[A-Za-z0-9_-]{8,256}$/.test(code) || !(await verifySignedState(env.GITHUB_CLIENT_SECRET, state, now))) {
      return reply({ error: 'Invalid or expired OAuth state' }, 400);
    }

    const stateHash = await sha256Hex(state);
    const stateRow = await db
      .prepare('DELETE FROM sync_oauth_states WHERE state_hash = ? AND expires_at > ? RETURNING device_label, platform, callback_url')
      .bind(stateHash, now)
      .first();
    if (!stateRow) return reply({ error: 'Invalid or expired OAuth state' }, 400);

    const redirectUri = `${url.origin}/v1/auth/github/callback`;
    const tokenResp = await fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!tokenResp.ok) return reply({ error: 'GitHub token exchange failed' }, 502);
    const tokenJson = await tokenResp.json().catch(() => null);
    const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token : '';
    if (!accessToken) return reply({ error: 'GitHub access token missing' }, 502);

    const userResp = await fetchImpl('https://api.github.com/user', {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'AI-Usage-Dashboard-Sync/1.1',
      },
    });
    if (!userResp.ok) return reply({ error: 'GitHub profile fetch failed' }, 502);
    const ghUser = await userResp.json().catch(() => null);
    const ghId = Number.isSafeInteger(ghUser?.id) && ghUser.id > 0 ? String(ghUser.id) : null;
    const ghLogin = typeof ghUser?.login === 'string' ? ghUser.login : '';
    if (!ghId || !ghLogin) return reply({ error: 'Invalid GitHub user profile' }, 502);
    const avatarUrl = sanitizeAvatarUrl(ghUser.avatar_url);

    let accountRow = await db
      .prepare("SELECT id, handle, provider, avatar_url, created_at FROM sync_accounts WHERE provider = 'github' AND provider_sub = ?")
      .bind(ghId)
      .first();

    if (accountRow) {
      await db
        .prepare('UPDATE sync_accounts SET avatar_url = ?, updated_at = ? WHERE id = ?')
        .bind(avatarUrl, now, accountRow.id)
        .run();
      accountRow = { ...accountRow, avatar_url: avatarUrl };
    } else {
      const accountId = randomHex(16);
      const handle = await resolveGitHubHandle(db, ghLogin, ghId, now);
      const memberDigest = await deriveMemberDigest(accountId, env);
      await db
        .prepare(
          `INSERT INTO sync_accounts(
             id, handle, provider, provider_sub, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at
           ) VALUES(?, ?, 'github', ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .bind(accountId, handle, ghId, avatarUrl, memberDigest, now, now)
        .run();
      accountRow = { id: accountId, handle, provider: 'github', avatar_url: avatarUrl, created_at: now };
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
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const parsed = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!parsed.ok || !allowedKeysOnly(parsed.value, new Set(['handoffCode', 'deviceLabel', 'platform']))) {
      return reply({ error: 'Invalid exchange payload' }, 400);
    }
    const { handoffCode } = parsed.value;
    if (typeof handoffCode !== 'string' || !HANDOFF_CODE_RE.test(handoffCode)) {
      return reply({ error: 'Invalid handoff code' }, 401);
    }
    const codeHash = await sha256Hex(handoffCode);
    const handoff = await db
      .prepare('DELETE FROM sync_oauth_handoffs WHERE code_hash = ? AND expires_at > ? RETURNING account_id, device_label, platform')
      .bind(codeHash, now)
      .first();
    if (!handoff) return reply({ error: 'Invalid or expired handoff code' }, 401);

    const deviceLabel = parsed.value.deviceLabel !== undefined
      ? sanitizeDeviceLabel(parsed.value.deviceLabel)
      : handoff.device_label;
    const platform = parsed.value.platform !== undefined
      ? sanitizePlatform(parsed.value.platform)
      : handoff.platform;
    if (!deviceLabel || !platform) return reply({ error: 'Invalid device metadata' }, 400);

    const accountRow = await db
      .prepare('SELECT id, handle, provider, avatar_url, created_at FROM sync_accounts WHERE id = ?')
      .bind(handoff.account_id)
      .first();
    if (!accountRow) return reply({ error: 'Account not found' }, 404);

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
        createdAt: session.account.createdAt,
      },
      currentDeviceId: session.device.id,
      devices: deviceRows.map((row) => publicDevice(row, session.device.id)),
    });
  }

  if (path === 'logout') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    await db.prepare('DELETE FROM sync_sessions WHERE token_hash = ?').bind(session.tokenHash).run();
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
    return reply({ ok: true, deletedDeviceId: targetDeviceId, purgedData: purgeData });
  }

  if (path === 'account') {
    if (req.method !== 'DELETE') return reply({ error: 'Method not allowed' }, 405, { Allow: 'DELETE' });
    const session = await authenticateSession(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    const { id: accountId, memberDigest } = session.account;
    await db.batch([
      db.prepare('DELETE FROM league_results WHERE member = ?').bind(memberDigest),
      db.prepare('DELETE FROM league_members WHERE member = ?').bind(memberDigest),
      db.prepare('DELETE FROM league_rooms WHERE owner = ?').bind(memberDigest),
      db.prepare('DELETE FROM standings WHERE owner = ?').bind(memberDigest),
      db.prepare('DELETE FROM sync_daily_usage WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM sync_quota_hourly WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM sync_sessions WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM sync_oauth_handoffs WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM sync_devices WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM sync_accounts WHERE id = ?').bind(accountId),
    ]);
    return reply({ ok: true, deleted: true });
  }

  return reply({ error: 'Not found' }, 404);
}
