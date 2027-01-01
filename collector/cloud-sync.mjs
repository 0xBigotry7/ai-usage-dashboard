import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { accountOwner, splitAccountId } from './accounts.mjs';
import { readDesktopPreferences, sourceConfiguration } from './desktop-preferences.mjs';
import desktopSources from './desktop-sources.json' with { type: 'json' };
import { withGauges } from './gauge.mjs';
import { attachCloudUsage, cloudUsageRange } from './cloud-usage.mjs';
import { API, currentAddress } from './league/addresses.mjs';
import { combineReportRows } from './league/combined.mjs';
import { enabledHistorySources, readPrimaryHistoryRows } from './league/history.mjs';
import { day, firstSyncSources, isPart, laterNames, modelBucket, partMark, periods as leaguePeriods, sources } from './league/stats.mjs';
import { keyRefusal } from './local-key.mjs';
import { withoutLocalDetails } from './outbound-snapshot.mjs';
import { isNewer, ownReading, samePlan, syncedReading } from './same-plan.mjs';
import { durationToWindow, HUB_VERSION } from './shared.mjs';
import { signInPage } from './sign-in-page.mjs';

export const DEFAULT_CLOUD_SYNC_ORIGIN = API;
export const CLOUD_SYNC_CSRF_HEADER = 'x-usage-hub-local';
export const CLOUD_SYNC_CSRF_VALUE = 'sync';

const MAX_LOCAL_BODY_BYTES = 64 * 1024;
const MAX_REMOTE_BODY_BYTES = 8 * 1024 * 1024;
// Initial sync, recovery and older servers can return the entire history.
// Keep smaller bounds for authentication and acknowledgements.
const MAX_PULL_BYTES = 32 * 1024 * 1024;
const PULL_TIMEOUT_MS = 60_000;
const REMOTE_TIMEOUT_MS = 15_000;
const PROVIDERS_TIMEOUT_MS = 5_000;
const PUSH_BATCH_SIZE = 400;
// Shorter uploads are over before anybody could read how far they are.
const LONG_UPLOAD_BATCHES = 10;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// An end further ahead than this is a mistake, not a long session.
const MAX_SESSION_AHEAD_MS = 400 * DAY_MS;
const QUOTA_HISTORY_HOURS = 31 * 24;
const sourceNames = new Map(desktopSources.map(({ id, name }) => [id, name]));
const MAX_TOKENS = 1_000_000_000_000;
const EARLIEST_DATE = '2020-01-01';
const EARLIEST_HOUR_BUCKET = Math.floor(Date.UTC(2020, 0, 1) / 3_600_000);
// Rings go stale in minutes, daily totals do not. Every tick looks for a new
// local quota reading, which is one small SQLite read, and contacts the
// service only if there is one. Every third tick is a full sync: it scans the
// month's logs and pulls, as often as before.
const AUTO_SYNC_INTERVAL_MS = 5 * 60_000;
const FULL_SYNC_EVERY = 3;
// A service that is down or overloaded is asked again after 15 and 30 minutes,
// then once an hour, until it has answered.
const LONGEST_REST_TICKS = 12;
// Opening a window asks for the other computers' latest. Not more often than
// this, however often it is opened.
const REFRESH_MIN_MS = 60_000;
// As long as the service keeps a browser sign-in open.
const OAUTH_WAIT_MS = 10 * 60_000;
const OAUTH_CALLBACK_PATH = '/api/cloud-sync/oauth/callback';
const OAUTH_DONE_PATH = '/api/cloud-sync/oauth/done';

const LOCAL_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const WINDOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const UNIT_RE = /^[A-Za-z0-9$€£¥%/_-]{1,16}$/;
const PART_RE = /^other:[a-z0-9.-]{1,50}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const FORBIDDEN_LABEL_RE = /(?:\/|\\|@|\.local\b|\b(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|eyJ|bearer\s+))/i;
const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const EMAIL_OTP_CODE_RE = /^\d{6}$/;

export const ROUTE_METHODS = {
  '/api/cloud-sync/status': 'GET, HEAD',
  '/api/cloud-sync/providers': 'GET, HEAD',
  '/api/cloud-sync/merged': 'GET, HEAD',
  '/api/cloud-sync/register': 'POST',
  '/api/cloud-sync/link': 'POST',
  '/api/cloud-sync/github/exchange': 'POST',
  '/api/cloud-sync/google/exchange': 'POST',
  '/api/cloud-sync/oauth/start': 'POST',
  '/api/cloud-sync/oauth/cancel': 'POST',
  [OAUTH_CALLBACK_PATH]: 'GET',
  [OAUTH_DONE_PATH]: 'GET',
  '/api/cloud-sync/email/start': 'POST',
  '/api/cloud-sync/email/verify': 'POST',
  '/api/cloud-sync/sync': 'POST',
  '/api/cloud-sync/replace': 'POST',
  '/api/cloud-sync/refresh': 'POST',
  '/api/cloud-sync/handle': 'POST',
  '/api/cloud-sync/settings': 'POST',
  '/api/cloud-sync/devices/remove': 'POST',
  '/api/cloud-sync/disconnect': 'POST',
};

function defaultDeviceLabel(platform = process.platform) {
  if (platform === 'darwin') return 'macOS Device';
  if (platform === 'linux') return 'Linux Device';
  if (platform === 'win32') return 'Windows Device';
  return 'My Device';
}

function runtimePlatform(platform = process.platform) {
  return ['darwin', 'linux', 'win32'].includes(platform) ? platform : 'unknown';
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validUtcDate(value, maxDate) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || day(ms) !== value) return false;
  return value >= EARLIEST_DATE && value <= maxDate;
}

function validTokenInt(value, min = 0) {
  return Number.isSafeInteger(value) && value >= min && value <= MAX_TOKENS;
}

export function sanitizeDeviceLabel(raw, fallback = defaultDeviceLabel()) {
  if (raw === undefined || raw === null || raw === '') return fallback;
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

export function normalizeCloudSyncOrigin(raw, { env = process.env, allowLocalHttp = false } = {}) {
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_CLOUD_SYNC_ORIGIN;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CloudSyncError('Invalid cloud sync origin URL', 400, 'invalid_origin');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CloudSyncError('Cloud sync origin must not include credentials or query parameters', 400, 'invalid_origin');
  }
  const localHttpAllowed = allowLocalHttp || env?.USAGE_HUB_CLOUD_SYNC_ALLOW_LOCAL_HTTP === '1';
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(localHttpAllowed && parsed.protocol === 'http:' && isLoopback)) {
    throw new CloudSyncError('Cloud sync origin must use HTTPS', 400, 'invalid_origin');
  }
  return currentAddress(parsed.origin);
}

export function normalizeEmailAddress(raw) {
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

export function maskEmailAddress(raw) {
  const normalized = normalizeEmailAddress(raw);
  if (!normalized) return null;
  const [local, domain] = normalized.split('@');
  if (local.length === 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  const stars = '*'.repeat(Math.min(4, local.length - 2));
  return `${local[0]}${stars}${local[local.length - 1]}@${domain}`;
}

function normalizeOtpCode(raw) {
  if (typeof raw !== 'string' || raw.length > 24) return null;
  const cleaned = raw.trim().replace(/[\s-]+/g, '');
  return EMAIL_OTP_CODE_RE.test(cleaned) ? cleaned : null;
}

export class CloudSyncError extends Error {
  constructor(message, status = 500, code = 'cloud_sync_error', details = null) {
    super(message);
    this.name = 'CloudSyncError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// What an app can say in its own language instead of the raw error.
function problemOf(error) {
  if (!(error instanceof CloudSyncError)) return null;
  if (error.code === 'network_error') return 'offline';
  return (error.status >= 500 && error.status !== 501) || error.message === 'Too many requests' ||
    /^(Cloud sync returned )?HTTP \d+$/.test(error.message) ? 'service' : null;
}

export function deriveSessionHash(accountId, source, utcDate, keyOrSession) {
  const salt = typeof accountId === 'string' && accountId ? accountId : 'local';
  return createHash('sha256')
    .update(`aiud-sync-session:v1:${salt}:${source}:${utcDate}:${String(keyOrSession ?? '')}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Strict allowlist sanitizer for daily token usage rows.
 * Accepts local League rows ({ date, source, key, model, total, cache, output, write, reasoning })
 * or normalized sync rows, and strips all prompts, paths, keys, hostnames, and raw session IDs.
 * With `named`, only rows that name a part of a row "other" (see `partMark`).
 */
export function sanitizeDailyUsageRow(row, accountId, now = Date.now(), { requireSplit = false, named = false } = {}) {
  if (!isPlainObject(row)) return null;
  const maxDate = day(now);
  const utcDate = typeof row.utcDate === 'string' ? row.utcDate : row.date;
  if (!validUtcDate(utcDate, maxDate)) return null;

  const source = typeof row.source === 'string' ? row.source.trim().toLowerCase() : '';
  if (!Object.hasOwn(sources, source)) return null;

  const rawModel = String(row.model ?? '')
    .trim()
    .toLowerCase()
    .replace(/-(?:20\d{6}|20\d\d-\d\d-\d\d)$/, '');
  const model = named ? String(row.model) : modelBucket(rawModel);
  // A name that only a later app knows is kept for it.
  if (named && !PART_RE.test(model)) return null;

  let sessionHash = null;
  if (typeof row.sessionHash === 'string' && /^[a-f0-9]{16,64}$/.test(row.sessionHash)) {
    sessionHash = row.sessionHash;
  } else if (typeof row.key === 'string' && row.key.length > 0) {
    sessionHash = deriveSessionHash(accountId, source, utcDate, row.key);
  } else if (typeof row.sessionId === 'string' && row.sessionId.length > 0) {
    sessionHash = deriveSessionHash(accountId, source, utcDate, row.sessionId);
  } else {
    sessionHash = deriveSessionHash(accountId, source, utcDate, `agg:${model}`);
  }

  const totalTokens = row.totalTokens ?? row.total;
  if (!validTokenInt(totalTokens, 1)) return null;

  const hasKnownSplit = requireSplit
    ? [row.inputTokens, row.cachedTokens, row.cacheWriteTokens, row.outputTokens].every(value => validTokenInt(value))
    : row.totalTokens !== undefined
      ? true
      : row.cache !== null && row.cache !== undefined && row.output !== null && row.output !== undefined;

  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let inputTokens = 0;
  let reasoningTokens = 0;

  if (hasKnownSplit) {
    const rawCache = row.cachedTokens ?? row.cache ?? 0;
    const rawWrite = row.cacheWriteTokens ?? row.write ?? 0;
    const rawOutput = row.outputTokens ?? row.output ?? 0;
    const rawReasoning = row.reasoningTokens ?? row.reasoning ?? 0;
    const rawInput =
      row.inputTokens !== undefined
        ? row.inputTokens
        : totalTokens - rawCache - rawWrite - rawOutput;

    if (
      validTokenInt(rawInput, 0) &&
      validTokenInt(rawCache, 0) &&
      validTokenInt(rawWrite, 0) &&
      validTokenInt(rawOutput, 0) &&
      rawInput + rawCache + rawWrite + rawOutput <= totalTokens
    ) {
      inputTokens = rawInput;
      cachedTokens = rawCache;
      cacheWriteTokens = rawWrite;
      outputTokens = rawOutput;
      if (validTokenInt(rawReasoning, 0) && rawReasoning <= outputTokens) {
        reasoningTokens = rawReasoning;
      }
    }
  }

  return {
    utcDate,
    source,
    model,
    sessionHash,
    totalTokens,
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
  };
}

function dailyKey(row) {
  return [row.utcDate, row.source, row.model, row.sessionHash].join('|');
}

export function sanitizeDailyUsageRows(rows, accountId, now = Date.now(), { retainDevice = false, named = false } = {}) {
  if (!Array.isArray(rows)) return [];
  const deduped = new Map();
  for (const raw of rows) {
    const clean = sanitizeDailyUsageRow(raw, accountId, now, { requireSplit: retainDevice, named });
    if (!clean) continue;
    // Only pull responses and their local card projection keep the winning
    // device. Never partition the session key by device or emit it on push.
    if (retainDevice && typeof raw.deviceId === 'string' && /^[a-f0-9]{32}$/.test(raw.deviceId) &&
        raw.sessionHash === clean.sessionHash) clean.deviceId = raw.deviceId;
    const dedupKey = dailyKey(clean);
    const existing = deduped.get(dedupKey);
    if (!existing || isBetterDailyRow(clean, existing)) {
      deduped.set(dedupKey, clean);
    }
  }
  return [...deduped.values()].sort((a, b) =>
    a.utcDate !== b.utcDate
      ? a.utcDate < b.utcDate ? -1 : 1
      : a.source !== b.source
        ? a.source < b.source ? -1 : 1
        : a.model !== b.model
          ? a.model < b.model ? -1 : 1
          : a.sessionHash < b.sessionHash ? -1 : 1,
  );
}

function componentSum(row) {
  return row.inputTokens + row.cachedTokens + row.cacheWriteTokens + row.outputTokens;
}

function isBetterDailyRow(incoming, existing) {
  if (incoming.totalTokens !== existing.totalTokens) {
    return incoming.totalTokens > existing.totalTokens;
  }
  const incSum = componentSum(incoming);
  const extSum = componentSum(existing);
  if (incSum !== extSum) return incSum > extSum;
  return incoming.reasoningTokens > existing.reasoningTokens;
}

/**
 * Strict allowlist sanitizer & hourly downsampler for quota history readings.
 * Only unsuffixed primary accounts can contribute. Dropping a suffix would
 * merge an extra or hosted account into the primary account's hourly reading.
 */
export function sanitizeQuotaHourlyRows(rows, now = Date.now(), { byDevice = false } = {}) {
  if (!Array.isArray(rows)) return [];
  const maxHourBucket = Math.floor((now + 86_400_000) / 3_600_000);
  const byBucket = new Map();

  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const rawProvider = typeof row.providerId === 'string' ? row.providerId : row.provider_id;
    const { base: baseProvider, key } = splitAccountId(String(rawProvider ?? '').trim().toLowerCase());
    if (key || !PROVIDER_ID_RE.test(baseProvider) || baseProvider.includes('--')) continue;
    if (!byDevice) {
      // The optional callback path must enforce the same boundary before the
      // hourly selection. Hosted dashboard publishing grants no quota access.
      if (row.deviceId || row.device_id || row.accountKey || row.accountSlot ||
          ['manual', 'remote_snapshot'].includes(row.sourceKind ?? row.source_kind)) continue;
      if (Object.hasOwn(row, 'local_observation') && (!row.local_observation ||
          row.local_observation !== (row.captured_at ?? row.capturedAt))) continue;
    }

    const windowId = String(row.windowId ?? row.window_id ?? '').trim();
    if (!WINDOW_ID_RE.test(windowId) || FORBIDDEN_LABEL_RE.test(windowId)) continue;

    let hourBucket = row.hourBucket ?? row.hour_bucket;
    let timestampMs = 0;
    if (!Number.isSafeInteger(hourBucket)) {
      const captured = row.capturedAt ?? row.captured_at;
      const parsedMs = typeof captured === 'string' ? Date.parse(captured) : NaN;
      if (!Number.isFinite(parsedMs)) continue;
      timestampMs = parsedMs;
      hourBucket = Math.floor(parsedMs / 3_600_000);
    } else {
      timestampMs = row.updatedAt ?? hourBucket * 3_600_000;
    }
    if (!Number.isSafeInteger(hourBucket) || hourBucket < EARLIEST_HOUR_BUCKET || hourBucket > maxHourBucket) {
      continue;
    }

    const rawPercent = row.usedPercent ?? row.used_percent ?? null;
    let usedPercent = null;
    if (rawPercent !== null && rawPercent !== undefined) {
      if (typeof rawPercent !== 'number' || !Number.isFinite(rawPercent) || rawPercent < 0 || rawPercent > 100) {
        continue;
      }
      usedPercent = rawPercent === 0 ? 0 : Math.round(rawPercent * 1000) / 1000;
    }

    const rawRemaining = row.remainingValue ?? row.remaining_value ?? null;
    let remainingValue = null;
    if (rawRemaining !== null && rawRemaining !== undefined) {
      if (typeof rawRemaining !== 'number' || !Number.isFinite(rawRemaining) || rawRemaining < 0 || rawRemaining > MAX_TOKENS) {
        continue;
      }
      remainingValue = rawRemaining === 0 ? 0 : Math.round(rawRemaining * 1_000_000) / 1_000_000;
    }

    if (usedPercent === null && remainingValue === null) continue;

    const rawUnit = row.unit ?? null;
    const unit = typeof rawUnit === 'string' && UNIT_RE.test(rawUnit.trim()) ? rawUnit.trim() : null;

    const rawResets = row.resetsAt ?? row.resets_at ?? null;
    let resetsAt = null;
    if (typeof rawResets === 'string' && rawResets.trim()) {
      const resetMs = Date.parse(rawResets);
      if (Number.isFinite(resetMs)) {
        const iso = new Date(resetMs).toISOString();
        if (ISO_UTC_RE.test(iso)) resetsAt = iso;
      }
    }

    // A server-assigned device id is only retained on pull. Never round-trip
    // it in a push or re-upload another device's readings.
    const deviceId = byDevice && typeof row.deviceId === 'string' && /^[a-f0-9]{32}$/.test(row.deviceId)
      ? row.deviceId : null;
    const bucketKey = `${deviceId ?? ''}|${baseProvider}|${windowId}|${hourBucket}`;
    const existing = byBucket.get(bucketKey);
    if (!existing || timestampMs >= existing.timestampMs) {
      byBucket.set(bucketKey, {
        timestampMs,
        value: {
          ...(deviceId ? { deviceId } : {}),
          providerId: baseProvider,
          windowId,
          hourBucket,
          usedPercent,
          remainingValue,
          unit,
          resetsAt,
          ...(byDevice && Number.isSafeInteger(row.updatedAt) && row.updatedAt > 0 ? { updatedAt: row.updatedAt } : {}),
        },
      });
    }
  }

  return [...byBucket.values()]
    .map((entry) => entry.value)
    .sort((a, b) =>
      a.hourBucket !== b.hourBucket
        ? a.hourBucket - b.hourBucket
        : a.providerId !== b.providerId
          ? a.providerId < b.providerId ? -1 : 1
          : a.windowId < b.windowId ? -1 : 1,
    );
}

export function summarizeDailyRows(rows) {
  const bySource = Object.fromEntries(Object.keys(sources).map((id) => [id, 0]));
  const byModel = {};
  const activeDates = new Set();
  let totalTokens = 0;
  let inputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let firstDate = null;
  let lastDate = null;

  for (const row of rows) {
    totalTokens += row.totalTokens;
    inputTokens += row.inputTokens;
    cachedTokens += row.cachedTokens;
    cacheWriteTokens += row.cacheWriteTokens;
    outputTokens += row.outputTokens;
    reasoningTokens += row.reasoningTokens;
    activeDates.add(row.utcDate);
    if (firstDate === null || row.utcDate < firstDate) firstDate = row.utcDate;
    if (lastDate === null || row.utcDate > lastDate) lastDate = row.utcDate;
    bySource[row.source] = (bySource[row.source] ?? 0) + row.totalTokens;
    byModel[row.model] = (Object.hasOwn(byModel, row.model) ? byModel[row.model] : 0) + row.totalTokens;
  }

  return {
    totalTokens,
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    activeDays: activeDates.size,
    firstDate,
    lastDate,
    bySource,
    byModel,
  };
}

/**
 * Merges local League rows with pulled cloud rows without double-counting mirrored sessions.
 * Returns League-compatible rows ({ date, source, key, model, total, cache, output, write, reasoning })
 * plus a cross-device summary.
 */
export function mergeCloudAndLocalRows({ localRows = [], cloudRows = [], accountId = null, now = Date.now() } = {}) {
  const combined = sanitizeDailyUsageRows([...cloudRows, ...localRows], accountId, now);
  const leagueRows = combined.map((row) => {
    const knownBreakdown =
      row.inputTokens > 0 || row.cachedTokens > 0 || row.cacheWriteTokens > 0 || row.outputTokens > 0;
    return {
      date: row.utcDate,
      source: row.source,
      key: row.sessionHash,
      model: row.model,
      total: row.totalTokens,
      cache: knownBreakdown ? row.cachedTokens : null,
      output: knownBreakdown ? row.outputTokens : null,
      write: row.cacheWriteTokens,
      ...(knownBreakdown && row.reasoningTokens > 0 ? { reasoning: row.reasoningTokens } : {}),
    };
  });
  return {
    version: 1,
    partial: false,
    rows: leagueRows,
    summary: summarizeDailyRows(combined),
  };
}

export const readLocalRetainedLeagueRows = readPrimaryHistoryRows;

// Read the same hourly samples for the live collector and offline inspector.
// history.recent() is chart data: it downsamples across hours and omits resets.
async function readLocalQuotaHourlyRows(env, now) {
  const dbPath = env?.USAGE_HUB_DB?.trim() || join(env?.HOME || homedir(), '.usage-hub', 'usage.db');
  if (!existsSync(dbPath)) return [];
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500');
    // An offline pre-upgrade database has no provenance. Leave it untouched.
    const columns = db.prepare('PRAGMA table_info(usage_history)').all();
    if (!columns.some(column => column.name === 'local_observation')) return [];
    return db.prepare(`
      WITH hourly AS (
        SELECT h.provider_id AS providerId, h.window_id AS windowId, h.used_percent AS usedPercent,
               h.captured_at AS capturedAt, h.resets_at AS resetsAt, h.remaining_value AS remainingValue,
               u.unit, ROW_NUMBER() OVER (
                 PARTITION BY h.provider_id, h.window_id, substr(h.captured_at, 1, 13)
                 ORDER BY h.captured_at DESC, h.id DESC
               ) AS rowNumber
        FROM usage_history h
        LEFT JOIN balance_units u ON u.history_id = h.id AND u.captured_at = h.captured_at
        WHERE h.local_observation = h.captured_at
          AND instr(h.provider_id, '--') = 0
          AND h.captured_at BETWEEN ? AND ?
      )
      SELECT * FROM hourly WHERE rowNumber = 1 ORDER BY capturedAt
    `).all(new Date(now - QUOTA_HISTORY_HOURS * HOUR_MS).toISOString(), new Date(now).toISOString());
  } finally {
    db.close();
  }
}

async function enabledSources(env, desktop, withDaily = false) {
  const settings = desktop ?? await readDesktopPreferences(
    join(env?.HOME || homedir(), '.usage-hub', 'desktop-connections.json'),
  );
  const providerSet = value => new Set((value || '').toLowerCase().split(/[,;\s]+/).filter(Boolean));
  const disabled = providerSet(env?.USAGE_HUB_DISABLE_PROVIDERS);
  const selected = providerSet(env?.USAGE_HUB_PROVIDERS);
  const allowed = new Set();
  for (const id of sourceNames.keys()) {
    const owner = accountOwner(id);
    if (disabled.has(id) || disabled.has(owner)) continue;
    if (selected.size && !selected.has(id) && !selected.has(owner) &&
        !(id === 'opencode-local' && selected.has('opencode'))) continue;
    if (sourceConfiguration(id, settings, env).mode !== 'off') allowed.add(id);
  }
  if (allowed.has('opencode-local') && !disabled.has('opencode')) allowed.add('opencode');
  // Turning on split accounts also excludes older unsplit history from
  // uploads, since that history is no longer attributable to one local slot.
  const quotas = new Set([...allowed].filter(id => settings.sources?.[id]?.separateAccounts !== true));
  if (!withDaily) return { allowed, quotas };
  const daily = new Map();
  for (const { source, configSource, settings: profile } of enabledHistorySources(env, settings, Object.keys(sources))) {
    if (allowed.has(source) && settings.sources?.[configSource]?.separateAccounts !== true) {
      daily.set(source, profile.revision);
    }
  }
  return { allowed, quotas, daily, settings };
}

// Daily totals are part of sync. Saving older BurnBoard reports remains a
// separate local choice. Never import remote displays, manual imports or
// account aliases into the data prepared for this device.
async function localCounters(env, readLocalLeagueRows, readOverviewRows, now) {
  const skipHistory = /^(0|false|off)$/i.test(env?.USAGE_HUB_LEAGUE_RETAIN?.trim() || '');
  const saved = skipHistory ? [] : await (readLocalLeagueRows?.() ?? readLocalRetainedLeagueRows(env));
  const { daily, quotas, settings } = await enabledSources(env, null, true);
  const current = await readOverviewRows?.(settings, env, now) ?? [];
  const rows = [...(Array.isArray(saved) ? saved : []), ...current].filter(row =>
    daily.has(row?.source) && (!row.device || row.device === 'local') &&
    !row.deviceId && !row.device_id && row.sourceKind !== 'remote_snapshot');
  return { rows, quotas, daily };
}

// The Worker returns only the winning device for a mirrored session. Keep
// this device's receipt on that same row when a peer becomes the winner.
// Receipts never cross the wire or outlive the row, account or device.
function receipt(row) {
  return [row.totalTokens, componentSum(row), row.reasoningTokens];
}

function acknowledgedDaily(state) {
  const known = new Map();
  if (state.enabled && state.deviceId && state.accountId && state.sessionToken) {
    for (const row of [...state.cloudRows, ...(state.namedRows ?? [])]) {
      if (!row?.deviceId) continue;
      const counts = row.deviceId === state.deviceId ? receipt(row) : row.localReceipt;
      if (Array.isArray(counts) && counts.length === 3 && counts.every(n => validTokenInt(n)) &&
          counts[0] <= row.totalTokens) known.set(dailyKey(row), counts);
    }
  }
  return known;
}

function pendingDaily(rows, known) {
  if (!known?.size) return rows;
  return rows.filter(row => {
    const prior = known.get(dailyKey(row));
    if (!prior) return true;
    const [total, split, reasoning] = receipt(row);
    if (total !== prior[0]) return total > prior[0];
    if (split !== prior[1]) return split > prior[1];
    return reasoning > prior[2];
  });
}

function quotaKey(row) {
  return [row.providerId, row.windowId, row.hourBucket].join('|');
}

function syncReceipts(state) {
  const acknowledgedQuota = new Map();
  if (state.enabled && state.accountId && state.sessionToken && state.deviceId) {
    for (const row of state.cloudQuotaHourly) {
      if (row?.deviceId === state.deviceId) acknowledgedQuota.set(quotaKey(row), row);
    }
  }
  return {
    acknowledged: acknowledgedDaily(state),
    acknowledgedQuota,
    acceptedSources: state.acceptedSources,
    acceptedNames: state.acceptedNames,
    confirmedLabel: state.devices.find(d => d?.id === state.deviceId)?.label,
  };
}

function changedQuota(row, known) {
  const prior = known?.get(quotaKey(row));
  return !prior || row.usedPercent !== prior.usedPercent || row.remainingValue !== prior.remainingValue ||
    row.unit !== prior.unit || row.resetsAt !== prior.resetsAt;
}

// What can travel: the sources every service knows, and those this one named.
function syncedSources(accepted) {
  return new Set([...firstSyncSources, ...(accepted ?? [])]);
}

// The parts of local rows 'other' as rows of their own. Only with names that
// the service knows, as another one costs the whole upload. A service that
// takes such rows at all knows every name from before the later ones.
function partRows(rows, accepted) {
  if (!accepted) return [];
  return rows.flatMap(({ date, source, key, parts }) => (Array.isArray(parts) ? parts : [])
    .filter(part => isPart(partMark + part?.model) && (!laterNames.has(part.model) || accepted.includes(part.model)))
    .map(part => ({ date, source, key, ...part, model: partMark + part.model })));
}

// Share the serialized POST bodies with the inspector. With no changes the
// pull doubles as a heartbeat and there is no POST body to send.
export async function buildSyncPushPlan({
  env = process.env, accountId, deviceLabel, includeQuota = false,
  readLocalLeagueRows, readOverviewRows, readLocalQuotaHourly, acknowledged, acknowledgedQuota, acceptedSources, acceptedNames, confirmedLabel, now = Date.now(),
} = {}) {
  const rawQuota = includeQuota === true
    ? await (readLocalQuotaHourly?.() ?? readLocalQuotaHourlyRows(env, now))
    : [];
  const { rows, quotas, daily } = await localCounters(env, readLocalLeagueRows, readOverviewRows, now);
  const accepted = syncedSources(acceptedSources);
  const dailyUsage = pendingDaily([
    ...sanitizeDailyUsageRows(rows, accountId, now),
    ...sanitizeDailyUsageRows(partRows(rows, acceptedNames), accountId, now, { named: true }),
  ], acknowledged).filter(row => accepted.has(row.source))
    // A long upload shows how many days are done, so a day's names go with its rows.
    .sort((a, b) => a.utcDate < b.utcDate ? -1 : a.utcDate > b.utcDate ? 1 : 0);
  const quotaHourly = sanitizeQuotaHourlyRows(rawQuota, now)
    .filter(row => quotas.has(row.providerId) && changedQuota(row, acknowledgedQuota));
  const label = sanitizeDeviceLabel(deviceLabel) || defaultDeviceLabel();
  const batches = [];
  for (let start = 0; start < Math.max(confirmedLabel === label ? 0 : 1, dailyUsage.length, quotaHourly.length); start += PUSH_BATCH_SIZE) {
    const body = {
      dailyUsage: dailyUsage.slice(start, start + PUSH_BATCH_SIZE),
      quotaHourly: quotaHourly.slice(start, start + PUSH_BATCH_SIZE),
      ...(start === 0 ? { deviceLabel: label } : {}),
    };
    batches.push({ body, serialized: JSON.stringify(body) });
  }
  return { dailyUsage, quotaHourly, batches, dailyScopes: daily };
}

// The days that are complete once each batch has arrived. A day whose rows are
// spread over several batches counts with the last of them.
function uploadDays(batches) {
  const last = new Map();
  for (const [index, { body }] of batches.entries()) {
    for (const row of body.dailyUsage) last.set(row.utcDate, index);
    for (const row of body.quotaHourly) last.set(day(row.hourBucket * HOUR_MS), index);
  }
  const ends = [...last.values()];
  return { totalDays: ends.length, doneAfter: index => ends.filter(end => end <= index).length };
}

// Rebuild public display metadata from stable IDs. No account labels, group
// names or styling are accepted from a remote snapshot. Monthly duration is
// intentionally omitted: the hourly contract does not include the cycle start.
function quotaWindowMetadata(provider, id) {
  const group = provider === 'antigravity' && /^(gemini|3p)_(5h|weekly)$/.exec(id);
  if (group) {
    const gemini = group[1] === 'gemini';
    const weekly = group[2] === 'weekly';
    return {
      label: `${gemini ? 'Gemini models' : 'Claude and GPT models'} · ${weekly ? 'Weekly' : '5 hours'}`,
      durationSeconds: weekly ? 604_800 : 18_000,
      group: gemini ? 'Gemini' : 'Claude',
      groupBrand: gemini ? null : 'claude',
      groupRank: gemini ? 0 : 1,
    };
  }
  const duration = { weekly: 604_800, daily: 86_400, five_hour: 18_000, '5h': 18_000 }[id];
  if (Number.isFinite(duration)) {
    const { label, durationSeconds } = durationToWindow(duration);
    return { label, durationSeconds };
  }
  return { label: id === 'monthly' ? 'Monthly' : id, durationSeconds: null };
}

// This computer's readings of a source by window, the card's own last. Null if
// the card cannot speak for the plan: one that failed or went stale, and an
// extra, split, manual or imported account.
function primaryReadings(card, recorded, now) {
  if (card?.state !== 'ready' || card.stale || card.isStale || card.historyOnly || card.accountKey || card.accountSlot ||
      ['remote_snapshot', 'manual'].includes(card.sourceKind) || !Array.isArray(card.windows)) return null;
  const readings = new Map(recorded);
  let live = false;
  const add = (windowId, reading) => {
    if (!(reading.at <= now)) return;
    readings.set(windowId, [...(recorded?.get(windowId) ?? []), ownReading(reading)]);
    live = true;
  };
  for (const window of card.windows) {
    if (Number.isFinite(window?.usedPercent)) add(window.id, windowReading(card, window));
  }
  if (card.billing === 'prepaid' && Number.isFinite(card.balance?.value)) add('balance', balanceReading(card));
  return live ? readings : null;
}

function windowReading(card, window) {
  return { used: window.usedPercent, resetsAt: window.resetsAt, at: Date.parse(window.updatedAt ?? card.updatedAt) };
}

function balanceReading(card) {
  return { balance: card.balance.value, unit: card.balance.unit ?? null, at: Date.parse(card.updatedAt) };
}

// A row says which hour a reading belongs to and when the service received its
// latest change. The start of the hour made a ring from three minutes ago look
// an hour old. A late upload of an old hour must not look new, so the time
// never leaves the row's own hour.
function readingTime(row, now) {
  const start = row.hourBucket * HOUR_MS;
  return Math.max(start, Math.min(row.updatedAt ?? start, start + HOUR_MS - 1, now));
}

// What the other computers read: a card for each plan of theirs, and for a
// plan this computer reads itself, what they can add to its own card.
function remoteProjection(state, allowed, now, local) {
  const devices = new Map((state.devices || []).map(device => [device?.id, device]));
  const primary = new Map(local.map(card => [card.id, card]));
  const samples = sanitizeQuotaHourlyRows(state.cloudQuotaHourly, now, { byDevice: true });
  const latest = new Map();
  const recorded = new Map();
  for (const row of samples) {
    const { providerId, deviceId, hourBucket, windowId } = row;
    if (!deviceId || !allowed.has(providerId) || (deviceId !== state.deviceId && !devices.has(deviceId))) continue;
    const age = now - hourBucket * HOUR_MS;
    if (age < 0) continue;
    const key = providerId + '|' + deviceId;
    if (primary.has(providerId) && (windowId === 'balance' ? row.remainingValue : row.usedPercent) !== null) {
      if (!recorded.has(key)) recorded.set(key, new Map());
      const windows = recorded.get(key);
      if (!windows.has(windowId)) windows.set(windowId, []);
      windows.get(windowId).push(syncedReading(row, now));
    }
    if (deviceId === state.deviceId || age >= 24 * HOUR_MS) continue;
    if (!latest.has(key)) latest.set(key, new Map());
    latest.get(key).set(windowId, row);
  }

  const own = new Map();
  const readings = id => {
    if (!own.has(id)) own.set(id, primaryReadings(primary.get(id), recorded.get(id + '|' + state.deviceId), now));
    return own.get(id);
  };
  const isOwnPlan = (providerId, deviceId) => {
    if (!readings(providerId)) return false;
    // Fable's limit is read through Claude's sign-in. It goes where that goes.
    const owner = accountOwner(providerId);
    if (owner !== providerId && latest.has(owner + '|' + deviceId)) return isOwnPlan(owner, deviceId);
    return samePlan(providerId, readings(providerId), recorded.get(providerId + '|' + deviceId) ?? new Map(), now);
  };

  const cards = new Map();
  const shared = new Map();
  const holders = new Map();
  for (const [key, windows] of latest) {
    const rows = [...windows.values()].filter(row => !row.resetsAt || Date.parse(row.resetsAt) > now);
    if (!rows.length) continue;
    const { providerId, deviceId } = rows[0];
    if (isOwnPlan(providerId, deviceId)) {
      if (!shared.has(providerId)) shared.set(providerId, { rows: new Map() });
      const plan = shared.get(providerId);
      holders.set(key, plan);
      for (const row of rows) {
        const known = plan.rows.get(row.windowId);
        if (!known || isNewer(providerId, row.windowId, syncedReading(known, now), syncedReading(row, now), now)) {
          plan.rows.set(row.windowId, row);
        }
      }
      continue;
    }
    const card = remoteCard(providerId, devices.get(deviceId), rows, now);
    if (!card) continue;
    cards.set(key, card);
    holders.set(key, card);
  }
  return { samples, cards, shared, holders };
}

function remoteCard(providerId, device, rows, now) {
  const balance = rows.find(row => row.windowId === 'balance' && row.remainingValue !== null && row.unit);
  const limits = rows.filter(row => row.windowId !== 'balance' && row.usedPercent !== null);
  if (!balance && !limits.length) return null;
  const suffix = createHash('sha256').update(device.id).digest('hex').slice(0, 12);
  const label = sanitizeDeviceLabel(device.label, 'Device') || 'Device';
  const alias = `${label} · ${suffix.slice(0, 4)}`;
  const name = sourceNames.get(providerId) ?? providerId;
  return {
    id: `${providerId}--cloud${suffix}`,
    name: `${name} · ${alias}`, sourceName: name, accountAlias: alias,
    shortName: providerId.slice(0, 2).toUpperCase(), accent: '#5999C6',
    plan: null, balance: null, message: null, tokenUsage: null,
    state: 'ready', sourceKind: 'remote_snapshot', source: `Cloud Sync · ${alias}`,
    updatedAt: new Date(Math.max(...rows.map(row => readingTime(row, now)))).toISOString(),
    attentionAfterSeconds: 2 * 3600,
    windows: byLength(limits.map(row => remoteWindow(providerId, row, now))),
    ...(balance ? {
      billing: 'prepaid',
      balance: { label: 'Balance', value: balance.remainingValue, unit: balance.unit },
    } : {}),
  };
}

function remoteWindow(providerId, row, now) {
  return {
    id: row.windowId, ...quotaWindowMetadata(providerId, row.windowId),
    usedPercent: row.usedPercent, remaining: row.remainingValue, used: null, limit: null,
    resetsAt: row.resetsAt, updatedAt: new Date(readingTime(row, now)).toISOString(),
  };
}

function byLength(windows) {
  return windows.sort((a, b) => (a.durationSeconds ?? Infinity) - (b.durationSeconds ?? Infinity) ||
    a.usedPercent - b.usedPercent);
}

// The card of a plan that other computers use too shows the newest reading,
// whichever of them took it. Their tokens stay a layer of their own: this
// card's log counts and cost are this computer's.
function withSharedReadings(card, plan, now) {
  let seen = 0;
  const newer = (row, reading) => {
    if (!row || !isNewer(card.id, row.windowId, ownReading(reading), syncedReading(row, now), now)) return false;
    seen = Math.max(seen, readingTime(row, now));
    return true;
  };
  let windows = card.windows.map(window => {
    const row = Number.isFinite(window?.usedPercent) ? plan.rows.get(window.id) : null;
    if (!newer(row, windowReading(card, window))) return window;
    const { usedPercent, remaining, used, resetsAt, updatedAt } = remoteWindow(card.id, row, now);
    return { ...window, usedPercent, remaining, used, resetsAt, updatedAt };
  });
  // A session in use there that this computer has not seen yet, or whose
  // source leaves out a session that has ended.
  const known = new Set(card.windows.map(window => window?.id));
  const added = [...plan.rows.values()].filter(row => row.windowId !== 'balance' && row.usedPercent > 0 &&
    Date.parse(row.resetsAt) > now && !known.has(row.windowId));
  if (added.length) {
    windows = byLength([...windows, ...added.map(row => remoteWindow(card.id, row, now))]);
    seen = Math.max(seen, ...added.map(row => readingTime(row, now)));
  }
  const row = plan.rows.get('balance');
  const balance = card.balance && row && newer(row, balanceReading(card))
    ? { ...card.balance, value: row.remainingValue } : card.balance;
  if (!seen && !plan.tokenEstimates) return card;
  const estimates = card.tokenEstimates?.length ? card.tokenEstimates : [card.tokenUsage].filter(Boolean);
  return {
    ...card, windows, balance,
    ...(seen > Date.parse(card.updatedAt) ? { updatedAt: new Date(seen).toISOString() } : {}),
    ...(plan.tokenEstimates ? { tokenEstimates: [...estimates, ...plan.tokenEstimates] } : {}),
  };
}

// The local cards and the other computers', for display only.
function withRemote(state, allowed, now, local, providers = local) {
  const { cards, shared, holders } = remoteProjection(state, allowed, now, local);
  if (holders.size && Array.isArray(state.cloudRows) && state.cloudRows.length) {
    const range = cloudUsageRange(now);
    const recent = rows => (rows ?? []).filter(row => typeof row?.utcDate === 'string' && row.utcDate >= range.from);
    const rows = sanitizeDailyUsageRows(recent(state.cloudRows), state.accountId, now, { retainDevice: true });
    const named = sanitizeDailyUsageRows(recent(state.namedRows), state.accountId, now, { named: true });
    attachCloudUsage(holders, rows, range, state.lastSyncAt, named);
  }
  const remote = withGauges([...cards.values()]);
  const own = providers.map(card => shared.has(card?.id) ? withSharedReadings(card, shared.get(card.id), now) : card);
  // Rings quote the readings, so they follow a newer one.
  const changed = own.some((card, index) => card !== providers[index]);
  return { own: changed ? withGauges(own) : providers, remote };
}

function remoteHistory(state, allowed, now, local) {
  const { samples, cards } = remoteProjection(state, allowed, now, local);
  const points = [];
  for (const row of samples) {
    const card = cards.get(row.providerId + '|' + row.deviceId);
    if (!card || row.usedPercent === null || !card.windows.some(w => w.id === row.windowId)) continue;
    const at = row.hourBucket * HOUR_MS;
    if (at > now || at < now - QUOTA_HISTORY_HOURS * HOUR_MS) continue;
    // Historical cycles are useful even after their reset. A sample that
    // was already expired when it was taken is not a live measurement.
    if (row.resetsAt && Date.parse(row.resetsAt) <= at) continue;
    points.push({ providerId: card.id, windowId: row.windowId, usedPercent: row.usedPercent,
      capturedAt: new Date(at).toISOString() });
  }
  return points;
}

export function remoteQuotaProviders(state, allowed, now = Date.now(), local = []) {
  return withRemote(state, allowed, now, local).remote;
}

function resolveStatePath(env = process.env, explicitPath = null) {
  if (typeof explicitPath === 'string' && explicitPath.trim()) return explicitPath.trim();
  if (typeof env?.USAGE_HUB_CLOUD_SYNC_FILE === 'string' && env.USAGE_HUB_CLOUD_SYNC_FILE.trim()) {
    return env.USAGE_HUB_CLOUD_SYNC_FILE.trim();
  }
  return join(env?.HOME || homedir(), '.usage-hub', 'cloud-sync.json');
}

function emptyState(env = process.env) {
  let origin = DEFAULT_CLOUD_SYNC_ORIGIN;
  if (typeof env?.USAGE_HUB_CLOUD_SYNC_ORIGIN === 'string' && env.USAGE_HUB_CLOUD_SYNC_ORIGIN.trim()) {
    try {
      origin = normalizeCloudSyncOrigin(env.USAGE_HUB_CLOUD_SYNC_ORIGIN, { env });
    } catch {
      origin = DEFAULT_CLOUD_SYNC_ORIGIN;
    }
  }
  return {
    version: 1,
    enabled: false,
    origin,
    accountId: null,
    handle: null,
    suggestedHandle: null,
    handleCustom: false,
    provider: null,
    avatarUrl: null,
    deviceId: null,
    deviceLabel: defaultDeviceLabel(),
    sessionToken: null,
    expiresAt: null,
    // The session was ended on another computer, before its time was up.
    signedOut: false,
    autoSync: false,
    includeQuota: false,
    autoPublishLeaderboard: false,
    // The person has set quota sync by hand on this device.
    quotaChosen: false,
    // What was on when a network mode without cloud access stopped it.
    suspended: null,
    lastSyncAt: null,
    lastError: null,
    devices: [],
    cloudRows: [],
    // The rows of a pull that name a part of a row "other". They stand apart,
    // as an older app would count them. Null until the first pull with names.
    namedRows: null,
    cloudQuotaHourly: [],
    dayCursor: null,
    hourCursor: null,
    // What this collector could name when it pulled cloudRows, and what the
    // service said it accepts.
    pulledSources: null,
    acceptedSources: null,
    acceptedNames: null,
    publishedSignature: null,
    mergedSummary: null,
  };
}

async function atomicWriteJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, { mode: 0o600, flag: 'wx', flush: true });
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600).catch(() => {});
    }
    await rename(tempPath, filePath);
    if (process.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => {});
    }
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

async function readStateFile(filePath, env) {
  const base = emptyState(env);
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isPlainObject(raw)) return base;
    if (raw.version !== undefined && raw.version !== base.version) {
      throw new CloudSyncError('Unsupported cloud sync settings version', 409, 'unsupported_version');
    }
    return {
      ...base,
      enabled: raw.enabled === true,
      origin: typeof raw.origin === 'string' ? currentAddress(raw.origin) : base.origin,
      accountId: typeof raw.accountId === 'string' ? raw.accountId : null,
      handle: typeof raw.handle === 'string' ? raw.handle : null,
      suggestedHandle:
        typeof raw.suggestedHandle === 'string' && raw.suggestedHandle.trim()
          ? raw.suggestedHandle.trim()
          : null,
      handleCustom: raw.handleCustom === true,
      provider: typeof raw.provider === 'string' ? raw.provider : null,
      avatarUrl: typeof raw.avatarUrl === 'string' ? raw.avatarUrl : null,
      deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : null,
      deviceLabel: sanitizeDeviceLabel(raw.deviceLabel) || base.deviceLabel,
      sessionToken: typeof raw.sessionToken === 'string' ? raw.sessionToken : null,
      expiresAt: Number.isSafeInteger(raw.expiresAt) ? raw.expiresAt : null,
      signedOut: raw.signedOut === true,
      autoSync: raw.autoSync === true,
      includeQuota: raw.includeQuota === true,
      autoPublishLeaderboard: raw.autoPublishLeaderboard === true,
      quotaChosen: raw.quotaChosen === true,
      suspended: isPlainObject(raw.suspended)
        ? { autoSync: raw.suspended.autoSync === true, includeQuota: raw.suspended.includeQuota === true } : null,
      lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      lastProblem: ['offline', 'service'].includes(raw.lastProblem) ? raw.lastProblem : null,
      devices: Array.isArray(raw.devices) ? raw.devices : [],
      cloudRows: Array.isArray(raw.cloudRows) ? raw.cloudRows : [],
      namedRows: Array.isArray(raw.namedRows) ? raw.namedRows : null,
      cloudQuotaHourly: Array.isArray(raw.cloudQuotaHourly) ? raw.cloudQuotaHourly : [],
      dayCursor: Array.isArray(raw.cloudRows) && validCursor(raw.dayCursor) ? raw.dayCursor : null,
      hourCursor: Array.isArray(raw.cloudQuotaHourly) && validCursor(raw.hourCursor) ? raw.hourCursor : null,
      pulledSources: typeof raw.pulledSources === 'string' ? raw.pulledSources : null,
      acceptedSources: Array.isArray(raw.acceptedSources) ? raw.acceptedSources : null,
      acceptedNames: Array.isArray(raw.acceptedNames) ? raw.acceptedNames : null,
      publishedSignature: typeof raw.publishedSignature === 'string' ? raw.publishedSignature : null,
      mergedSummary: isPlainObject(raw.mergedSummary) ? raw.mergedSummary : null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return base;
    if (error instanceof CloudSyncError) throw error;
    throw new CloudSyncError('Cannot read cloud sync settings', 409, 'invalid_state');
  }
}

function networkError(error) {
  return new CloudSyncError(
    withoutLocalDetails(`Cloud sync request failed: ${error?.message || 'network error'}`),
    502,
    'network_error',
  );
}

async function readBoundedResponseJson(response, maxBytes = MAX_REMOTE_BODY_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CloudSyncError('Cloud sync response exceeded size limit', 502, 'response_too_large');
    }
    return text ? JSON.parse(text) : {};
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read().catch((error) => { throw networkError(error); });
      if (done) break;
      const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
      total += bytes.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CloudSyncError('Cloud sync response exceeded size limit', 502, 'response_too_large');
      }
      text += decoder.decode(bytes, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof CloudSyncError) throw error;
    throw new CloudSyncError('Malformed cloud sync response', 502, 'bad_gateway');
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new CloudSyncError('Invalid JSON from cloud sync service', 502, 'bad_gateway');
  }
}

// Signing in switches everything on. The same account coming back, after its
// session ended, finds what was paused or left out on this computer as it was.
function choicesAtSignIn(state, accountId) {
  const same = Boolean(accountId) && state.accountId === accountId;
  return {
    same,
    autoSync: !same || state.autoSync || state.suspended?.autoSync === true,
    includeQuota: !same || state.includeQuota || state.suspended?.includeQuota === true,
  };
}

export function publicSyncStatus(state, now = Date.now()) {
  const expired = state.expiresAt !== null && state.expiresAt <= now;
  const connected = Boolean(state.enabled && state.sessionToken && state.accountId) && !expired;
  return {
    connected,
    // A session ends after 90 days without use, or when it is removed
    // elsewhere. Say so: sync that stops while the settings still read
    // "connected" looks like a fault.
    signInExpired: Boolean(state.accountId) && !connected,
    // The same, but ended on another computer: this one was removed there, or
    // the whole account was deleted. The service answers both alike.
    signedOut: Boolean(state.accountId) && !connected && state.signedOut === true,
    paused: connected && !state.autoSync,
    // Paused by hand before the session ended: signing in will not undo it.
    staysPaused: Boolean(state.accountId) && !connected && !choicesAtSignIn(state, state.accountId).autoSync,
    // Signed in before quota sync came with the sign-in, and never asked.
    // Older versions stored "off" for both, so nobody is switched on silently.
    quotaOffer: connected && state.autoSync && !state.includeQuota && !state.quotaChosen,
    enabled: Boolean(state.enabled),
    origin: state.origin,
    handle: state.handle,
    suggestedHandle: state.suggestedHandle ?? null,
    handleCustom: state.handleCustom === true,
    provider: state.provider,
    avatarUrl: state.avatarUrl,
    deviceId: state.deviceId,
    deviceLabel: state.deviceLabel,
    autoSync: Boolean(state.autoSync),
    includeQuota: state.includeQuota === true,
    autoPublishLeaderboard: Boolean(state.autoPublishLeaderboard),
    lastSyncAt: state.lastSyncAt,
    lastError: state.lastError,
    lastProblem: state.lastError ? state.lastProblem ?? null : null,
    devices: Array.isArray(state.devices) ? state.devices : [],
    mergedSummary: state.mergedSummary ?? null,
    syncedSources: [...syncedSources(state.acceptedSources)],
  };
}

function validCursor(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// A missing partition list means a full snapshot. An empty list is a
// successful check with no changes. Only advance cursors with a complete,
// validated replacement, including empty partitions after a device purge.
function changedSet(keys, revision, previous, validKey) {
  if (!validCursor(revision) || (keys !== null &&
      (!validCursor(previous) || revision < previous || !Array.isArray(keys) || !keys.every(validKey) ||
       (keys.length === 0) !== (revision === previous)))) {
    throw new CloudSyncError('Invalid sync cursor', 502, 'invalid_response');
  }
  return keys === null ? null : new Set(keys);
}

function replaceBuckets(cached, clean, raw, changed, field) {
  if (changed === null) return clean;
  if (!Array.isArray(raw) || clean.length !== raw.length || clean.some(row => !changed.has(row[field]))) {
    throw new CloudSyncError('Incomplete sync response', 502, 'invalid_response');
  }
  if (!changed.size) return cached;
  return [...cached.filter(row => !changed.has(row[field])), ...clean].sort((a, b) =>
    a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0);
}

// Internal metadata for the dry run. Keep the hashing salt out of the local API.
// Signed out, it describes the first upload after signing in: all of it, since
// a new session has no receipts, with the quota that comes with the sign-in.
// Which sources and names the service accepts is known only then, so none is left out.
export async function readSyncPreviewSettings(env = process.env, stateFile = null) {
  const state = await readStateFile(resolveStatePath(env, stateFile), env);
  const status = publicSyncStatus(state);
  return { ...status, accountId: state.accountId, ...(status.connected ? syncReceipts(state)
    : { includeQuota: choicesAtSignIn(state, state.accountId).includeQuota,
      acceptedSources: Object.keys(sources), acceptedNames: [...laterNames] }) };
}

export function createCloudSyncClient({
  env = process.env,
  stateFile = null,
  fetchImpl = fetch,
  canUseCloud = () => true,
  prepareOverview = null,
  readOverviewRows = null,
  waitForRetry = (ms, signal) => delay(ms, undefined, { signal }),
  allowLocalHttp = false,
  now = () => Date.now(),
} = {}) {
  const filePath = resolveStatePath(env, stateFile);
  let queue = Promise.resolve();
  let timer = null;
  // One browser sign-in at a time, in memory only. A restart forgets it.
  let signIn = null;
  let lastRefresh = -Infinity;
  let runAutoSync;
  // How often in a row the service had no answer, and the ticks left to skip.
  let troubles = 0;
  let resting = 0;
  let permission = new AbortController();
  // Capture scopes before queueing. Revocation must stop a delayed retry
  // without cancelling a concurrent login or a sync outside that scope.
  let scopes = { automatic: new AbortController(), quota: new AbortController(), publication: new AbortController() };
  function revoke(scope) {
    scopes[scope].abort();
    scopes = { ...scopes, [scope]: new AbortController() };
  }

  // Computers removed here. A sync under way may still hold or fetch the list
  // from before, so they are left out of whatever it reads, shows and saves.
  const removed = new Set();
  const withoutRemoved = state => removed.size && state.devices.some(d => removed.has(d?.id))
    ? { ...state, devices: state.devices.filter(d => !removed.has(d?.id)) } : state;

  // How far a long upload is, while it runs.
  let upload = null;
  // A full sync that the network cut off. Light rounds do not send the rest.
  let cutOff = false;

  const publicStatus = state => publicSyncStatus(withoutRemoved(state), now());

  // The service moves the end of a session while it is used, and says so with
  // each answer. Kept here, and saved once it is a day ahead of the file.
  let extended = null;
  function noteSessionEnd(token, header) {
    if (extended?.token !== token || !/^\d{1,16}$/.test(header ?? '')) return;
    const end = Number(header);
    if (end > extended.expiresAt && end <= now() + MAX_SESSION_AHEAD_MS) extended.expiresAt = end;
  }

  async function load() {
    const state = withoutRemoved(await readStateFile(filePath, env));
    if (!state.sessionToken || state.expiresAt === null) return state;
    if (extended?.token !== state.sessionToken || extended.saved !== state.expiresAt) {
      extended = { token: state.sessionToken, saved: state.expiresAt, expiresAt: state.expiresAt };
    }
    return { ...state, expiresAt: extended.expiresAt };
  }

  function save(given) {
    const state = withoutRemoved(given);
    if (!state.sessionToken || extended?.token !== state.sessionToken) return atomicWriteJson(filePath, state);
    if (extended.expiresAt - extended.saved >= DAY_MS) extended.saved = extended.expiresAt;
    return atomicWriteJson(filePath, { ...state, expiresAt: extended.saved });
  }

  function requireCloud() {
    if (canUseCloud() !== true) {
      throw new CloudSyncError('Cloud sync is disabled by privacy settings', 403, 'cloud_disabled');
    }
  }

  function requireOpenSession(state) {
    if (state.expiresAt !== null && state.expiresAt <= now()) {
      throw new CloudSyncError('Cloud sync session has expired', 401, 'session_expired');
    }
  }

  // What is left once the service refuses the session. If that comes before its
  // time was up, somebody ended it on another computer. This one may be in other
  // hands by now, so what the others had sent goes too.
  function ended(state) {
    const signedOut = state.expiresAt === null || state.expiresAt > now();
    return {
      ...state, enabled: false, sessionToken: null, signedOut,
      ...(signedOut ? {
        devices: [], cloudRows: [], namedRows: null, cloudQuotaHourly: [], dayCursor: null, hourCursor: null,
        mergedSummary: null, publishedSignature: null,
      } : {}),
    };
  }

  // The service no longer knows this session: say so from now on.
  async function endsWithSession(run) {
    try {
      return await run();
    } catch (error) {
      if (error?.status === 401) {
        await save({ ...ended(await load()), lastError: withoutLocalDetails(error.message), lastProblem: null });
      }
      throw error;
    }
  }

  // Check the session at the time of disclosure, never against a chart's
  // historical timestamp. A pause also invalidates in-flight disk reads,
  // even if the user turns cloud access back on before they settle.
  function canReadPull(state, signal) {
    return !signal.aborted && Boolean(state?.enabled && state.sessionToken && state.accountId && state.deviceId) &&
      (state.expiresAt === null || state.expiresAt > now()) && canUseCloud() === true;
  }

  // `project` gets the saved state, the enabled sources and the local cards
  // that may stand for a plan of the other computers. Undefined without them.
  async function remoteDisplay(providers, timestamp, desktop, project) {
    if (canUseCloud() !== true) return;
    const { signal } = permission;
    try {
      const state = await load();
      if (!state.includeQuota || !canReadPull(state, signal)) return;
      const { allowed, quotas } = await enabledSources(env, desktop);
      const result = project(state, allowed, timestamp, providers.filter(card => quotas.has(card.id)));
      return canReadPull(state, signal) ? result : undefined;
    } catch {
      // Unreadable settings must not suppress the local dashboard.
      return;
    }
  }

  function serialize(fn) {
    const { signal } = permission;
    const next = queue.then(() => {
      if (signal.aborted) throw new CloudSyncError('Cloud sync was paused', 403, 'cloud_disabled');
      return fn(signal);
    });
    queue = next.catch(() => {});
    return next;
  }

  async function remoteCall(origin, path, { method = 'GET', token = null, body = undefined, timeoutMs = REMOTE_TIMEOUT_MS, maxBytes = MAX_REMOTE_BODY_BYTES, signal = permission.signal } = {}) {
    requireCloud();
    const safeOrigin = normalizeCloudSyncOrigin(origin, { env, allowLocalHttp });
    const headers = {
      Accept: 'application/json',
      'User-Agent': `AI-Usage-Dashboard/${HUB_VERSION}`,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    let serializedBody;
    if (body !== undefined) {
      serializedBody = typeof body === 'string' ? body : JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(serializedBody, 'utf8'));
    }

    let response;
    try {
      response = await fetchImpl(`${safeOrigin}${path}`, {
        method,
        headers,
        body: serializedBody,
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      throw networkError(error);
    }

    const payload = await readBoundedResponseJson(response, response.ok ? maxBytes : MAX_REMOTE_BODY_BYTES).catch((error) => {
      if (!response.ok) return { error: `HTTP ${response.status}` };
      throw error;
    });

    if (!response.ok) {
      const msg = typeof payload?.error === 'string' ? payload.error : `Cloud sync returned HTTP ${response.status}`;
      const details = {};
      if (response.status === 429) {
        const seconds = Number(response.headers?.get('Retry-After'));
        if (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 120) details.retryAfterMs = seconds * 1000;
      }
      if (Number.isSafeInteger(payload?.attemptsRemaining) && payload.attemptsRemaining >= 0) {
        details.attemptsRemaining = payload.attemptsRemaining;
      }
      if (typeof payload?.locked === 'boolean') {
        details.locked = payload.locked;
      }
      throw new CloudSyncError(
        withoutLocalDetails(msg),
        response.status,
        'remote_error',
        Object.keys(details).length > 0 ? details : null,
      );
    }
    if (token) noteSessionEnd(token, response.headers?.get('X-Session-Expires-At'));
    return payload;
  }

  // A device can exhaust its own budget during a large initial upload.
  // Only replay the rejected operation, and only on explicit server advice.
  async function syncRequest(signal, run) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await run(attempt);
      } catch (error) {
        const ms = error.details?.retryAfterMs;
        if (attempt >= 2 || error.status !== 429 || !ms) throw error;
        await waitForRetry(ms, signal);
      }
    }
  }

  async function pullInternal(state, { since = null, includeQuota = false, accepted = [], signal, persist = true } = {}) {
    const knownSources = Object.keys(sources).join(',');
    const params = new URLSearchParams({ sources: knownSources, names: '1' });
    if (since) params.set('since', since);
    else {
      params.set('changes', '1');
      // Days pulled before an update could name a source came without its rows,
      // and days pulled by an app without model names came without those.
      if (validCursor(state.dayCursor) && state.pulledSources === knownSources && state.namedRows) {
        params.set('dayCursor', String(state.dayCursor));
      }
      if (includeQuota && validCursor(state.hourCursor)) params.set('hourCursor', String(state.hourCursor));
    }
    if (includeQuota) {
      params.set('includeQuota', '1');
      params.set('quotaByDevice', '1');
      params.set('quotaSinceHour', String(Math.floor(now() / HOUR_MS) - QUOTA_HISTORY_HOURS));
    }
    const query = params.toString();
    const read = () => remoteCall(state.origin, `/v1/sync/pull${query ? `?${query}` : ''}`, {
      method: 'GET', token: state.sessionToken, signal, timeoutMs: PULL_TIMEOUT_MS, maxBytes: MAX_PULL_BYTES,
    });
    const pulled = signal ? await syncRequest(signal, read) : await read();
    signal?.throwIfAborted();
    const currentNow = now();
    // Whether a day or an hour can have begun is for the service's clock to
    // say: behind it, another computer's rows of today look like tomorrow's.
    const latest = Math.max(currentNow, Number.isSafeInteger(pulled.serverTime) ? pulled.serverTime : 0);
    const changes = pulled.changes;
    if (!Array.isArray(pulled.mergedRows) || (changes && (
        pulled.account?.id !== state.accountId || !Array.isArray(pulled.devices) ||
        (includeQuota && !Array.isArray(pulled.quotaHourly))))) {
      throw new CloudSyncError('Incomplete sync response', 502, 'invalid_response');
    }
    const days = changes ? changedSet(changes.days, changes.dayRevision, state.dayCursor,
      key => typeof key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(key)) : null;
    const hours = changes && includeQuota
      ? changedSet(changes.hours, changes.hourRevision, state.hourCursor, validCursor) : null;
    const daily = sanitizeDailyUsageRows(pulled.mergedRows, state.accountId, latest, { retainDevice: true });
    if (changes && daily.length !== pulled.mergedRows.length) {
      throw new CloudSyncError('Incomplete daily snapshot', 502, 'invalid_response');
    }
    const cleanRows = replaceBuckets(state.cloudRows, daily, pulled.mergedRows, days, 'utcDate');
    // A missing name leaves a part of a row without a value. No total hangs on it.
    const named = sanitizeDailyUsageRows(pulled.namedRows, state.accountId, latest, { retainDevice: true, named: true });
    const pulledNames = replaceBuckets(state.namedRows ?? [], named, named, days, 'utcDate');
    // For a large account the service leaves out the oldest names. One that was
    // just sent stays known here, or every sync would send it again.
    const returned = new Set(pulledNames.map(dailyKey));
    const namedRows = [...pulledNames, ...accepted
      .filter(row => row.model.startsWith(partMark) && !returned.has(dailyKey(row)))
      .map(row => ({ ...row, deviceId: state.deviceId }))];
    const confirmed = daily.length || named.length || accepted.length ? acknowledgedDaily(state) : new Map();
    for (const row of accepted) confirmed.set(dailyKey(row), receipt(row));
    // A retry after a lost push response may confirm a smaller local
    // mirror without changing the winning row, or even its day revision.
    for (const row of accepted.length ? [...cleanRows, ...namedRows] : [...daily, ...named]) {
      if (!row.deviceId || row.deviceId === state.deviceId) continue;
      const prior = confirmed.get(dailyKey(row));
      if (prior && prior[0] <= row.totalTokens) row.localReceipt = prior;
    }
    const quota = includeQuota
      ? sanitizeQuotaHourlyRows(pulled.quotaHourly ?? [], latest, { byDevice: true })
      : [];
    if (changes && includeQuota && quota.length !== pulled.quotaHourly.length) {
      throw new CloudSyncError('Incomplete hourly snapshot', 502, 'invalid_response');
    }
    const cutoff = Math.floor(currentNow / HOUR_MS) - QUOTA_HISTORY_HOURS;
    const cleanQuota = includeQuota
      ? replaceBuckets(state.cloudQuotaHourly, quota, pulled.quotaHourly, hours, 'hourBucket')
        .filter(row => row.hourBucket >= cutoff)
      : [];
    const devices = Array.isArray(pulled.devices) ? pulled.devices : state.devices;
    const previous = new Map(state.devices.map(d => [d.id, d]));

    const nextState = {
      ...state,
      handle: typeof pulled.account?.handle === 'string' ? pulled.account.handle : state.handle,
      suggestedHandle:
        typeof pulled.account?.suggestedHandle === 'string'
          ? pulled.account.suggestedHandle
          : pulled.account?.suggestedHandle === null
            ? null
            : state.suggestedHandle,
      handleCustom:
        typeof pulled.account?.handleCustom === 'boolean'
          ? pulled.account.handleCustom
          : state.handleCustom,
      provider: typeof pulled.account?.provider === 'string' ? pulled.account.provider : state.provider,
      avatarUrl: pulled.account?.avatarUrl ?? state.avatarUrl,
      devices: days?.size === 0 ? devices.map(d => ({ ...previous.get(d.id), ...d })) : devices,
      pulledSources: knownSources,
      acceptedSources: Array.isArray(pulled.sources)
        ? pulled.sources.filter(id => typeof id === 'string' && Object.hasOwn(sources, id)) : null,
      acceptedNames: Array.isArray(pulled.names) ? pulled.names.filter(name => laterNames.has(name)) : null,
      dayCursor: changes?.dayRevision ?? null,
      hourCursor: includeQuota ? changes?.hourRevision ?? null : null,
      cloudRows: cleanRows,
      namedRows,
      cloudQuotaHourly: cleanQuota,
      mergedSummary: days?.size === 0 && state.mergedSummary ? state.mergedSummary : summarizeDailyRows(cleanRows),
      lastSyncAt: new Date(currentNow).toISOString(),
      lastError: null,
    };
    if (persist) await save(nextState);
    troubles = resting = 0;
    return {
      state: nextState,
      pull: {
        rowCount: cleanRows.length,
        quotaCount: cleanQuota.length,
        totals: nextState.mergedSummary,
        devices: nextState.devices,
        serverTime: pulled.serverTime ?? currentNow,
      },
    };
  }

  // Signing in is the choice to sync: usage and quota start at once. Joining
  // the public board is a different choice and always starts off. A new
  // sign-in starts from an empty account and never carries another user's
  // cached rows or choices. Signing in to the same account again keeps what
  // this device had chosen, so a paused device stays paused.
  async function connect(result, { origin, label, provider, handle = null, includeQuota, restore = true }) {
    if (!result?.account?.id || !result.sessionToken || !(result.deviceId || result.device?.id)) {
      throw new CloudSyncError('Incomplete sign-in response', 502, 'invalid_response');
    }
    const previous = await load();
    const chosen = choicesAtSignIn(previous, result.account.id);
    const quotaAsked = typeof includeQuota === 'boolean';
    const state = {
      ...emptyState(env),
      enabled: true,
      autoSync: chosen.autoSync,
      includeQuota: quotaAsked ? includeQuota : chosen.includeQuota,
      quotaChosen: quotaAsked || (chosen.same && previous.quotaChosen),
      origin,
      accountId: result.account.id,
      handle: result.account.handle ?? handle,
      suggestedHandle:
        typeof result.account.suggestedHandle === 'string' && result.account.suggestedHandle.trim()
          ? result.account.suggestedHandle.trim()
          : null,
      handleCustom: result.account.handleCustom === true,
      provider: result.account.provider ?? provider,
      avatarUrl: result.account.avatarUrl ?? null,
      deviceId: result.deviceId ?? result.device.id,
      deviceLabel: sanitizeDeviceLabel(result.device?.label, label) || label,
      sessionToken: result.sessionToken,
      expiresAt: result.expiresAt ?? null,
      devices: result.device ? [{ ...result.device, current: true }] : [],
      mergedSummary: summarizeDailyRows([]),
    };
    await save(state);
    const pull = () => firstPull(state);
    // A browser is waiting for its page, or a person for the recovery code.
    // Let them go; the pull follows, ahead of this computer's own first upload:
    // it brings the other computers' data and which sources may be sent.
    if (restore === 'after') void serialize(pull).catch(() => {});
    const pulled = restore === true ? await pull() : null;
    if (state.autoSync) void runAutoSync?.();
    return pulled ? { ok: true, status: publicStatus(pulled.state), ...(pulled.pull ? { pull: pulled.pull } : {}) }
      : { ok: true, status: publicStatus(state), recoveryCode: result.recoveryCode };
  }

  // The device is signed in by now. A dropped connection here is a sync to
  // retry, not a sign-in that failed.
  async function firstPull(state) {
    try {
      return await pullInternal(state, { includeQuota: state.includeQuota });
    } catch (error) {
      if (permission.signal.aborted || canUseCloud() !== true) throw error;
      const failed = { ...state, lastError: withoutLocalDetails(error?.message || 'Sync failed'), lastProblem: problemOf(error) };
      await save(failed);
      return { state: failed };
    }
  }

  function exchangeOAuth(provider, { handoffCode, deviceLabel, origin, includeQuota } = {}, restore = true, wanted = () => true) {
    return serialize(async () => {
      const current = await load();
      const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
      const label = sanitizeDeviceLabel(deviceLabel, current.deviceLabel);
      if (!label) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
      if (typeof handoffCode !== 'string' || !handoffCode.trim()) {
        throw new CloudSyncError('handoffCode is required', 400, 'invalid_handoff');
      }
      const result = await remoteCall(safeOrigin, `/v1/auth/${provider}/exchange`, {
        method: 'POST',
        body: { handoffCode: handoffCode.trim(), deviceLabel: label, platform: runtimePlatform() },
      });
      if (!wanted()) {
        // Cancelled while the service was answering: leave no session behind.
        await remoteCall(safeOrigin, '/v1/auth/logout', { method: 'POST', token: result.sessionToken }).catch(() => {});
        throw new CloudSyncError('This sign-in is no longer open', 400, 'invalid_sign_in');
      }
      return connect(result, { origin: safeOrigin, label, provider, includeQuota, restore });
    });
  }

  const client = {
    stateFile: filePath,

    async getStatus() {
      const state = await load();
      if (signIn?.state === 'waiting' && signIn.until <= now()) signIn = null;
      return {
        ...publicStatus(state),
        cloudAllowed: canUseCloud() === true,
        upload,
        // What the app waits for while the browser is open.
        signIn: signIn && signIn.state !== 'exchanging' ? signIn.state : signIn ? 'waiting' : null,
      };
    },

    // Send the browser away with an address on this computer to come back to.
    // The nonce ties that address to this request: without it any web page
    // could sign this computer in to somebody else's account.
    async startOAuth({ provider, deviceLabel, origin, includeQuota } = {}, returnTo) {
      requireCloud();
      if (!['github', 'google'].includes(provider)) {
        throw new CloudSyncError('Unknown sign-in method', 400, 'invalid_provider');
      }
      const state = await load();
      const safeOrigin = normalizeCloudSyncOrigin(origin ?? state.origin, { env, allowLocalHttp });
      const label = sanitizeDeviceLabel(deviceLabel, state.deviceLabel);
      if (!label) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
      signIn = {
        state: 'waiting', nonce: randomBytes(24).toString('hex'), until: now() + OAUTH_WAIT_MS,
        provider, origin: safeOrigin, label, includeQuota,
      };
      const callback = new URL(OAUTH_CALLBACK_PATH, returnTo);
      callback.searchParams.set('state', signIn.nonce);
      const url = new URL(`/v1/auth/${provider}/start`, safeOrigin);
      url.searchParams.set('platform', runtimePlatform());
      url.searchParams.set('callbackUrl', callback.href);
      return { ok: true, url: url.href, expiresInSeconds: OAUTH_WAIT_MS / 1000 };
    },

    async finishOAuth({ state, code, provider, refused = false } = {}) {
      const waiting = signIn;
      const expected = Buffer.from(waiting?.nonce ?? '');
      const given = Buffer.from(typeof state === 'string' ? state : '');
      if (waiting?.state !== 'waiting' || waiting.until <= now() || provider !== waiting.provider ||
          expected.length !== given.length || !timingSafeEqual(expected, given)) {
        throw new CloudSyncError('This sign-in is no longer open', 400, 'invalid_sign_in');
      }
      if (refused) {
        signIn = { state: 'failed' };
        throw new CloudSyncError('The sign-in was refused', 403, 'sign_in_refused');
      }
      waiting.state = 'exchanging';
      try {
        const result = await exchangeOAuth(provider, {
          handoffCode: code, deviceLabel: waiting.label, origin: waiting.origin, includeQuota: waiting.includeQuota,
        }, 'after', () => signIn === waiting);
        if (signIn === waiting) signIn = null;
        return result;
      } catch (error) {
        if (signIn === waiting) signIn = { state: 'failed' };
        throw error;
      }
    },

    cancelOAuth() {
      signIn = null;
      return { ok: true };
    },

    async getProviders({ origin } = {}) {
      const state = await load();
      const safeOrigin = normalizeCloudSyncOrigin(origin ?? state.origin, { env, allowLocalHttp });
      let remote = null;
      try {
        remote = await remoteCall(safeOrigin, '/v1/auth/providers', {
          method: 'GET',
          timeoutMs: PROVIDERS_TIMEOUT_MS,
        });
      } catch {
        remote = null;
      }
      const recoveryCode = remote ? remote.recoveryCode !== false : true;
      const github = remote?.github === true;
      const google = remote?.google === true;
      const emailOtp = remote?.emailOtp === true;
      return {
        origin: safeOrigin,
        recoveryCode,
        github,
        google,
        emailOtp,
        githubStartUrl: `${safeOrigin}/v1/auth/github/start`,
        googleStartUrl: `${safeOrigin}/v1/auth/google/start`,
      };
    },

    async withRemoteQuotas(providers, timestamp = now(), desktop) {
      const shown = await remoteDisplay(providers, timestamp, desktop,
        (state, allowed, at, local) => withRemote(state, allowed, at, local, providers));
      if (!shown) return providers;
      return shown.remote.length ? [...shown.own, ...shown.remote] : shown.own;
    },

    async remoteHistoryPoints(providers, timestamp = now(), desktop) {
      return await remoteDisplay(providers, timestamp, desktop, remoteHistory) ?? [];
    },

    // Project an existing scan against *other* linked devices. This is not
    // the retained-history API: neither it nor the circle poll reads logs,
    // persists rows, triggers a network request or replays our own uploads.
    async readCombinedLeague({ rows, all = false, sources: selected, currentMonth = false, sinceDate = null, everySource = false }) {
      if (canUseCloud() !== true) return;
      const { signal } = permission;
      try {
        const state = await load();
        if (!canReadPull(state, signal)) return;
        const at = now();
        const linked = new Set(state.devices.map(device => device?.id)
          .filter(id => typeof id === 'string' && id !== state.deviceId && /^[a-f0-9]{32}$/.test(id)));
        if (!linked.size) return;
        const desktop = await readDesktopPreferences(join(env.HOME || homedir(), '.usage-hub', 'desktop-connections.json'));
        const allowed = new Set(Array.from(enabledHistorySources(env, desktop, selected), entry => entry.source));
        const since = typeof sinceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(sinceDate)
          ? sinceDate
          : currentMonth ? day(at).slice(0, 7) + '-01' : all ? '' : leaguePeriods(at)[2] + '-01';
        // Old caches lack provenance. Wait for a normal pull instead of
        // guessing whether their pre-merged winner is local or remote.
        const remote = sanitizeDailyUsageRows(state.cloudRows.filter(row =>
          linked.has(row?.deviceId) && (everySource || allowed.has(row.source)) && row.utcDate >= since &&
          typeof row.sessionHash === 'string' && /^[a-f0-9]{16,64}$/.test(row.sessionHash)), state.accountId, at);
        if (!remote.length) return;
        const named = sanitizeDailyUsageRows((state.namedRows ?? []).filter(row => row?.utcDate >= since),
          state.accountId, at, { named: true });
        const result = combineReportRows(rows, remote,
          (source, date, key) => deriveSessionHash(state.accountId, source, date, key), named);
        if (result && canReadPull(state, signal)) return {
          version: 1, rows: result, combined: true, partial: false,
          lastSyncAt: ISO_UTC_RE.test(state.lastSyncAt) ? state.lastSyncAt : null,
        };
      } catch {
        // Invalid cloud or source settings leave the local report intact.
        return undefined;
      }
    },

    async readMergedLeagueRows(localRows = null, { includeQuota = false } = {}) {
      const { signal } = permission;
      const state = canUseCloud() === true ? await load() : null;
      const local = Array.isArray(localRows) ? localRows
        : (await localCounters(env, null, readOverviewRows, now())).rows;
      const connected = canReadPull(state, signal);
      const merged = mergeCloudAndLocalRows({
        localRows: local,
        cloudRows: connected ? state.cloudRows : [],
        accountId: connected ? state.accountId : null,
        now: now(),
      });
      return {
        ...merged,
        connected,
        devices: connected ? state.devices : [],
        ...(includeQuota ? { quotaHourly: connected && state.includeQuota ? state.cloudQuotaHourly : [] } : {}),
      };
    },

    register({ handle, deviceLabel, origin, includeQuota } = {}) {
      return serialize(async () => {
        const current = await load();
        const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
        const safeLabel = sanitizeDeviceLabel(deviceLabel, current.deviceLabel);
        if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
        if (typeof handle !== 'string' || !handle.trim()) {
          throw new CloudSyncError('Handle is required', 400, 'invalid_handle');
        }

        const result = await remoteCall(safeOrigin, '/v1/auth/register', {
          method: 'POST',
          body: {
            handle: handle.trim(),
            deviceLabel: safeLabel,
            platform: runtimePlatform(),
          },
        });

        return connect(result, {
          origin: safeOrigin, label: safeLabel, provider: 'recovery', handle: handle.trim(), includeQuota, restore: 'after',
        });
      });
    },

    link({ handle, recoveryCode, deviceLabel, origin, includeQuota } = {}) {
      return serialize(async () => {
        const current = await load();
        const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
        const safeLabel = sanitizeDeviceLabel(deviceLabel, current.deviceLabel);
        if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
        if (typeof handle !== 'string' || !handle.trim() || typeof recoveryCode !== 'string' || !recoveryCode.trim()) {
          throw new CloudSyncError('Handle and recoveryCode are required', 400, 'invalid_credentials');
        }

        const result = await remoteCall(safeOrigin, '/v1/auth/link', {
          method: 'POST',
          body: {
            handle: handle.trim(),
            recoveryCode: recoveryCode.trim(),
            deviceLabel: safeLabel,
            platform: runtimePlatform(),
          },
        });

        return connect(result, {
          origin: safeOrigin, label: safeLabel, provider: 'recovery', handle: handle.trim(), includeQuota,
        });
      });
    },

    exchangeGitHub: options => exchangeOAuth('github', options),
    exchangeGoogle: options => exchangeOAuth('google', options),

    startEmailAuth({ email, handle, origin } = {}) {
      return serialize(async () => {
        const current = await load();
        const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
        const normalizedEmail = normalizeEmailAddress(email);
        if (!normalizedEmail) {
          throw new CloudSyncError('Please enter a valid email address', 400, 'invalid_email');
        }
        const payload = { email: normalizedEmail };
        if (typeof handle === 'string' && handle.trim()) {
          payload.handle = handle.trim();
        }
        const result = await remoteCall(safeOrigin, '/v1/auth/email/start', {
          method: 'POST',
          body: payload,
        });
        return {
          ok: true,
          expiresInSeconds: Number.isSafeInteger(result?.expiresInSeconds) ? result.expiresInSeconds : 600,
          maskedEmail: maskEmailAddress(normalizedEmail),
        };
      });
    },

    verifyEmailAuth({ email, code, handle, deviceLabel, origin, includeQuota } = {}) {
      return serialize(async () => {
        const current = await load();
        const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
        const safeLabel = sanitizeDeviceLabel(deviceLabel, current.deviceLabel);
        if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
        const normalizedEmail = normalizeEmailAddress(email);
        if (!normalizedEmail) {
          throw new CloudSyncError('Please enter a valid email address', 400, 'invalid_email');
        }
        const cleanCode = normalizeOtpCode(code);
        if (!cleanCode) {
          throw new CloudSyncError('Verification code must be 6 digits', 400, 'invalid_code');
        }

        const body = {
          email: normalizedEmail,
          code: cleanCode,
          deviceLabel: safeLabel,
          platform: runtimePlatform(),
        };
        if (typeof handle === 'string' && handle.trim()) {
          body.handle = handle.trim();
        }

        const result = await remoteCall(safeOrigin, '/v1/auth/email/verify', {
          method: 'POST',
          body,
        });

        // Never persist plaintext email or verification code to disk.
        return connect(result, { origin: safeOrigin, label: safeLabel, provider: 'email', includeQuota });
      });
    },

    sync({
      readLocalLeagueRows = null,
      readLocalQuotaHourly = null,
      publishLeaderboard = undefined,
      periods = undefined,
      rooms = undefined,
      includeDaily = false,
      includeQuota,
      automatic = false,
      // Only quota readings, no log scan, and no request without a new one.
      light = false,
      // With `light`: ask for the other computers' data in any case.
      fetchPeers = false,
      // Off: token totals go out, quota readings only come in.
      sendQuota = true,
    } = {}) {
      const granted = scopes;
      return serialize(async (access) => {
        const current = await load();
        if (!current.enabled || !current.sessionToken || !current.accountId) {
          return {
            ok: false,
            skipped: true,
            reason: 'not_connected',
            status: publicStatus(current),
          };
        }

        if (automatic && (!current.autoSync || !canReadPull(current, access))) {
          return { ok: false, skipped: true, reason: 'paused', status: publicStatus(current) };
        }
        requireCloud();
        if (includeQuota !== undefined && typeof includeQuota !== 'boolean') {
          throw new CloudSyncError('includeQuota must be a boolean', 400, 'invalid_settings');
        }
        const syncQuota = includeQuota ?? current.includeQuota;
        const shouldPublish = typeof publishLeaderboard === 'boolean'
          ? publishLeaderboard : current.autoPublishLeaderboard === true;
        const signal = AbortSignal.any([
          access,
          ...(automatic ? [granted.automatic.signal] : []),
          ...(syncQuota ? [granted.quota.signal] : []),
          ...(shouldPublish ? [granted.publication.signal] : []),
        ]);
        let latestState = current;
        try {
          signal.throwIfAborted();
          requireOpenSession(current);
          // A previous interrupted sync may already have written many batches.
          // Recover server-confirmed counters before planning the next upload.
          if (current.lastError) {
            latestState = (await pullInternal(current, { includeQuota: syncQuota, signal })).state;
          }
          if (light && cutOff) void runAutoSync?.();
          cutOff = false;
          // One shared Overview read even with the dashboard window closed.
          // The inspector only reads its cached projection.
          if (!light) await prepareOverview?.(now());
          signal.throwIfAborted();
          requireCloud();
          const currentNow = now();
          const { dailyUsage, quotaHourly, batches, dailyScopes } = await buildSyncPushPlan({
            env, accountId: current.accountId, deviceLabel: current.deviceLabel, includeQuota: syncQuota && sendQuota,
            readLocalLeagueRows: light ? () => [] : readLocalLeagueRows,
            readOverviewRows: light ? null : readOverviewRows,
            readLocalQuotaHourly, now: currentNow,
            ...syncReceipts(latestState),
          });
          if (light && !fetchPeers && !batches.length) {
            return { ok: true, skipped: true, reason: 'unchanged', status: publicStatus(latestState) };
          }
          let acceptedDaily = 0;
          let acceptedQuota = 0;
          const days = batches.length >= LONG_UPLOAD_BATCHES ? uploadDays(batches) : null;
          if (days?.totalDays > 1) upload = { doneDays: 0, totalDays: days.totalDays };
          for (const [index, { body, serialized }] of batches.entries()) {
            const pushed = await syncRequest(signal, async attempt => {
              if (index > 0 || attempt > 0) {
                // Settings can change mid-upload or during Retry-After.
                const { daily, quotas } = await enabledSources(env, null, true);
                if (body.dailyUsage.some(row => daily.get(row.source) !== dailyScopes.get(row.source)) ||
                    body.quotaHourly.some(row => !quotas.has(row.providerId))) {
                  throw new CloudSyncError('Sources changed. Sync again to refresh the batch.', 409, 'sources_changed');
                }
              }
              signal.throwIfAborted();
              return remoteCall(current.origin, '/v1/sync/push', {
                method: 'POST', token: current.sessionToken, body: serialized, signal,
              });
            });
            acceptedDaily += pushed.acceptedDaily ?? 0;
            acceptedQuota += pushed.acceptedQuota ?? 0;
            if (upload) upload = { ...upload, doneDays: days.doneAfter(index) };
          }
          upload = null;

          signal.throwIfAborted();
          const pulled = await pullInternal(latestState, {
            signal, includeQuota: syncQuota, accepted: acceptedDaily === dailyUsage.length ? dailyUsage : [],
            // Save the publication receipt and the new snapshot together.
            persist: !shouldPublish,
          });
          latestState = pulled.state;

          let publishResult = null;
          // Explicit publication always runs. A successful automatic day/month
          // submission remains valid across restarts and quota-only changes.
          const signature = validCursor(latestState.dayCursor) && !periods && !rooms
            ? JSON.stringify([latestState.dayCursor, day(currentNow), latestState.handle, Boolean(includeDaily)])
            : null;
          if (shouldPublish && !(automatic && signature && signature === latestState.publishedSignature)) {
            signal.throwIfAborted();
            const targetPeriods =
              Array.isArray(periods) && periods.length > 0
                ? periods
                : leaguePeriods(currentNow).slice(0, 2);
            const targetRooms = Array.isArray(rooms) && rooms.length > 0 ? rooms : ['open'];
            publishResult = await syncRequest(signal, () => remoteCall(current.origin, '/v1/sync/leaderboard/publish', {
              method: 'POST',
              token: current.sessionToken,
              signal,
              body: {
                periods: targetPeriods,
                rooms: targetRooms,
                includeDaily: Boolean(includeDaily),
              },
            }));
            if (signature && publishResult?.ok && publishResult.published?.length === targetPeriods.length &&
                publishResult.published.every(p => p.published || p.reason === 'below_minimum')) {
              latestState.publishedSignature = signature;
            }
          }
          if (shouldPublish) await save(latestState);

          return {
            ok: true,
            status: publicStatus(pulled.state),
            push: {
              acceptedDaily,
              acceptedQuota,
              sanitizedDailyCount: dailyUsage.length,
              sanitizedQuotaCount: quotaHourly.length,
            },
            pull: pulled.pull,
            publish: publishResult,
          };
        } catch (error) {
          upload = null;
          if (signal.aborted) throw new CloudSyncError('Cloud sync was paused', 403, 'cloud_disabled');
          const sanitizedMsg = withoutLocalDetails(error?.message || 'Sync failed');
          const revoked = error instanceof CloudSyncError && error.status === 401;
          cutOff ||= !light && problemOf(error) === 'offline';
          const failedState = {
            ...(revoked ? ended(latestState) : latestState),
            ...(error?.code === 'invalid_response' ? { dayCursor: null, hourCursor: null, publishedSignature: null } : {}),
            lastError: sanitizedMsg,
            lastProblem: problemOf(error),
          };
          await save(failedState);
          throw error;
        }
      });
    },

    // Make this device's cloud totals equal to what it counts now, lower
    // figures included. Without `replace` it only reports both sides.
    // `expectedTokens` is the local total that the user agreed to.
    async replaceUsage({ replace = false, expectedTokens, readLocalLeagueRows } = {}) {
      const access = permission.signal;
      const compared = await serialize(async () => {
        const current = await load();
        if (!current.enabled || !current.sessionToken || !current.accountId) {
          throw new CloudSyncError('Cloud sync is not connected', 401, 'not_connected');
        }
        requireOpenSession(current);
        access.throwIfAborted();
        requireCloud();
        const { state } = await endsWithSession(() =>
          pullInternal(current, { includeQuota: current.includeQuota, signal: access }));
        await prepareOverview?.(now());
        access.throwIfAborted();
        const { dailyUsage } = await buildSyncPushPlan({
          env, accountId: state.accountId, readLocalLeagueRows, readOverviewRows,
          acceptedSources: state.acceptedSources, now: now(),
        });
        const { totalTokens, activeDays } = summarizeDailyRows(dailyUsage);
        const stored = state.devices.find(d => d.id === state.deviceId);
        const result = {
          ok: true,
          replaced: false,
          cloud: { totalTokens: stored?.totalTokens ?? 0, activeDays: stored?.activeDays ?? 0 },
          local: { totalTokens, activeDays },
          status: publicStatus(state),
        };
        if (replace !== true) return result;
        if (!totalTokens) throw new CloudSyncError('No local token totals to upload', 409, 'nothing_to_upload');
        if (!validTokenInt(expectedTokens, 1) || totalTokens < expectedTokens) {
          throw new CloudSyncError('Local token totals changed since they were shown', 409, 'local_totals_changed');
        }
        // Forget what the service confirmed before asking it to delete. If the
        // reply is lost, the saved error makes the next sync pull first and
        // then upload whatever is missing. The other devices' rows stay: the
        // total of all devices would otherwise read as this one's until then.
        const others = rows => rows.filter(row => row.deviceId && row.deviceId !== state.deviceId)
          .map(row => ({ ...row, localReceipt: undefined }));
        await save({
          ...state, cloudRows: others(state.cloudRows), namedRows: others(state.namedRows), dayCursor: null, publishedSignature: null,
          lastError: 'Cloud totals are being replaced',
          lastProblem: null,
        });
        try {
          await endsWithSession(() => syncRequest(access, () => remoteCall(state.origin, '/v1/sync/usage', {
            method: 'DELETE', token: state.sessionToken, signal: access,
          })));
        } catch (error) {
          if (error?.status !== 404) throw error;
          await save(state);
          throw new CloudSyncError('This sync service cannot replace totals yet', 501, 'replace_unsupported');
        }
        return { ...result, replaced: true };
      });
      if (!compared.replaced) return compared;
      try {
        // Token totals were agreed to. What this Mac read during a pause was not.
        const { status, push, publish } = await client.sync({ readLocalLeagueRows, sendQuota: compared.status.autoSync });
        return { ...compared, status, push, publish };
      } catch (error) {
        throw new CloudSyncError(`Cloud totals were cleared but not fully uploaded: ${error?.message}`, 502, 'replace_incomplete');
      }
    },

    // The network mode took cloud access away. Stop in-flight uploads, drop
    // work already waiting on the queue, and turn everything off on disk.
    // Remember what was on for the way back.
    pause() {
      permission.abort();
      permission = new AbortController();
      signIn = null;
      return client.updateSettings({
        autoSync: false, autoPublishLeaderboard: false, includeQuota: false, suspend: true,
      });
    },

    // Cloud access is back and this device never signed out, so it syncs as
    // before. Publishing is not resumed: it was stopped, and is asked again.
    resume() {
      return serialize(async () => {
        const current = await load();
        const { suspended } = current;
        if (!suspended || canUseCloud() !== true) return { ok: true, status: publicStatus(current) };
        const next = {
          ...current, suspended: null,
          autoSync: current.autoSync || suspended.autoSync,
          includeQuota: current.includeQuota || suspended.includeQuota,
        };
        await save(next);
        if (next.autoSync) void runAutoSync?.();
        return { ok: true, status: publicStatus(next) };
      });
    },

    // Somebody is looking. Fetch what the other computers sent since, and
    // send this one's latest reading. Paused means paused here too.
    async refresh(ctx = {}) {
      const state = await load();
      if (!state.autoSync || !canReadPull(state, permission.signal)) {
        return { ok: false, skipped: true, reason: 'paused', status: publicStatus(state) };
      }
      const at = now();
      const last = Math.max(lastRefresh, state.lastError ? -Infinity : Date.parse(state.lastSyncAt ?? '') || -Infinity);
      if (at >= last && at - last < REFRESH_MIN_MS) {
        return { ok: true, skipped: true, reason: 'recent', status: publicStatus(state) };
      }
      lastRefresh = at;
      return client.sync({ ...ctx, automatic: true, light: true, fetchPeers: true });
    },

    updateHandle({ handle, useAccountName = false, anonymous = false } = {}) {
      return serialize(async () => {
        const current = await load();
        if (!current.enabled || !current.sessionToken || !current.accountId) {
          throw new CloudSyncError('Cloud sync is not connected', 401, 'not_connected');
        }
        const wantsAnonymous = anonymous === true;
        const wantsAccountName = useAccountName === true;
        const hasExplicitHandle = handle !== undefined && handle !== null;
        if (Number(wantsAnonymous) + Number(wantsAccountName) + Number(hasExplicitHandle) !== 1) {
          throw new CloudSyncError('Specify handle, useAccountName, or anonymous', 400, 'invalid_handle');
        }
        let body;
        if (wantsAnonymous) {
          body = { anonymous: true };
        } else if (wantsAccountName) {
          body = { useAccountName: true };
        } else {
          const clean = typeof handle === 'string' ? handle.trim().replace(/^@+/, '').trim() : '';
          if (!clean) {
            throw new CloudSyncError('Handle is required', 400, 'invalid_handle');
          }
          body = { handle: clean };
        }
        const result = await endsWithSession(() => remoteCall(current.origin, '/v1/auth/handle', {
          method: 'PATCH',
          token: current.sessionToken,
          body,
        }));
        const nextState = {
          ...current,
          handle: typeof result?.account?.handle === 'string' ? result.account.handle : current.handle,
          suggestedHandle:
            typeof result?.account?.suggestedHandle === 'string'
              ? result.account.suggestedHandle
              : result?.account?.suggestedHandle === null
                ? null
                : current.suggestedHandle,
          handleCustom:
            typeof result?.account?.handleCustom === 'boolean'
              ? result.account.handleCustom
              : current.handleCustom,
          lastError: null,
        };
        await save(nextState);
        return {
          ok: true,
          status: publicStatus(nextState),
        };
      });
    },

    updateSettings({ autoSync, autoPublishLeaderboard, includeQuota, deviceLabel, suspend = false } = {}) {
      if (autoSync === false) revoke('automatic');
      if (autoPublishLeaderboard === false) revoke('publication');
      if (includeQuota === false) revoke('quota');
      return serialize(async () => {
        const current = await load();
        const next = { ...current };
        if (suspend === true) {
          // Also while the session has ended: signing in to the same account
          // later must not find sync paused by nothing but the network mode.
          if (current.accountId && (current.autoSync || current.includeQuota)) {
            next.suspended = {
              autoSync: current.autoSync || current.suspended?.autoSync === true,
              includeQuota: current.includeQuota || current.suspended?.includeQuota === true,
            };
          }
        } else {
          if (typeof includeQuota === 'boolean') next.quotaChosen = true;
          // Turned off by hand while suspended: nothing left to bring back.
          if (current.suspended && (autoSync === false || includeQuota === false)) {
            next.suspended = {
              autoSync: current.suspended.autoSync && autoSync !== false,
              includeQuota: current.suspended.includeQuota && includeQuota !== false,
            };
          }
        }
        if (autoSync || autoPublishLeaderboard || includeQuota) requireCloud();
        if (includeQuota !== undefined) {
          if (typeof includeQuota !== 'boolean') {
            throw new CloudSyncError('includeQuota must be a boolean', 400, 'invalid_settings');
          }
          next.includeQuota = includeQuota;
          if (!includeQuota) {
            next.cloudQuotaHourly = [];
            next.hourCursor = null;
          }
        }
        if (autoSync !== undefined) {
          if (typeof autoSync !== 'boolean') {
            throw new CloudSyncError('autoSync must be a boolean', 400, 'invalid_settings');
          }
          next.autoSync = autoSync;
        }
        if (autoPublishLeaderboard !== undefined) {
          if (typeof autoPublishLeaderboard !== 'boolean') {
            throw new CloudSyncError('autoPublishLeaderboard must be a boolean', 400, 'invalid_settings');
          }
          if (!autoPublishLeaderboard) next.publishedSignature = null;
          next.autoPublishLeaderboard = autoPublishLeaderboard;
        }
        if (deviceLabel !== undefined) {
          const safeLabel = sanitizeDeviceLabel(deviceLabel);
          if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
          next.deviceLabel = safeLabel;
        }
        if (next.autoSync !== current.autoSync || next.autoPublishLeaderboard !== current.autoPublishLeaderboard ||
            next.includeQuota !== current.includeQuota || next.deviceLabel !== current.deviceLabel ||
            next.quotaChosen !== current.quotaChosen || !isDeepStrictEqual(next.suspended, current.suspended) ||
            next.hourCursor !== current.hourCursor || next.publishedSignature !== current.publishedSignature ||
            next.cloudQuotaHourly.length !== current.cloudQuotaHourly.length) {
          await save(next);
          if (next.autoSync && (!current.autoSync || (next.includeQuota && !current.includeQuota))) void runAutoSync?.();
        }
        return {
          ok: true,
          status: publicStatus(next),
        };
      });
    },

    // Signs another computer of this account out. It does not wait its turn
    // behind a running upload, which can take minutes: a lost computer should
    // not stay signed in that long. Works during a pause and does not end it.
    async removeDevice({ deviceId } = {}) {
      requireCloud();
      const current = await load();
      if (!current.enabled || !current.sessionToken || !current.accountId) {
        throw new CloudSyncError('Cloud sync is not connected', 401, 'not_connected');
      }
      requireOpenSession(current);
      if (typeof deviceId !== 'string' || !/^[a-f0-9]{32}$/.test(deviceId)) {
        throw new CloudSyncError('Invalid device id', 400, 'invalid_device');
      }
      if (deviceId === current.deviceId) {
        throw new CloudSyncError('Use Disconnect to sign out this computer', 400, 'own_device');
      }
      if (!removed.has(deviceId)) {
        if (!current.devices.some(d => d?.id === deviceId)) {
          throw new CloudSyncError('This computer is not in the device list', 404, 'device_not_found');
        }
        try {
          await remoteCall(current.origin, `/v1/auth/devices/${deviceId}`, { method: 'DELETE', token: current.sessionToken });
        } catch (error) {
          if (error?.status === 401) {
            await serialize(() => endsWithSession(async () => {
              // Signed in anew while the service was answering.
              if ((await load()).sessionToken === current.sessionToken) throw error;
            }));
          }
          // Removed on another computer in the meantime: that is what was asked for.
          if (!(error?.status === 404 && error.message === 'Device not found')) throw error;
        }
        removed.add(deviceId);
        // For the next start. Until then `removed` keeps it out of sight.
        void serialize(async () => save(await load())).catch(() => {});
      }
      return { ok: true, status: publicStatus(current) };
    },

    disconnect({ deleteCloudAccount = false } = {}) {
      permission.abort();
      permission = new AbortController();
      signIn = null;
      return serialize(async () => {
        const current = await load();
        let deletedCloudAccount = false;
        if (current.enabled && current.sessionToken) {
          if (deleteCloudAccount === true) {
            await endsWithSession(() => remoteCall(current.origin, '/v1/auth/account', {
              method: 'DELETE',
              token: current.sessionToken,
            }));
            deletedCloudAccount = true;
          } else {
            // Best-effort remote session revoke; local disconnect always proceeds.
            await remoteCall(current.origin, '/v1/auth/logout', {
              method: 'POST',
              token: current.sessionToken,
            }).catch(() => {});
          }
        }
        const cleared = {
          ...emptyState(env),
          origin: current.origin,
          deviceLabel: current.deviceLabel,
        };
        await save(cleared);
        return {
          ok: true,
          deletedCloudAccount,
          status: publicStatus(cleared),
        };
      });
    },

    startAutoSync(ctx = {}, intervalMs = AUTO_SYNC_INTERVAL_MS) {
      if (timer) return;
      let running = false;
      let again = false;
      let ticks = 0;
      const run = async (full) => {
        if (running || runAutoSync !== start || canUseCloud() !== true) return;
        running = true;
        try {
          const state = await load();
          if (runAutoSync !== start || !state.autoSync || !canReadPull(state, permission.signal)) return;
          await client.sync({ ...ctx, automatic: true, light: !full });
        } catch (error) {
          // Recorded in state.lastError; never crash background loop.
          if (error?.code !== 'network_error' && (error?.status === 429 || error?.status >= 500)) {
            resting = Math.min(FULL_SYNC_EVERY * 2 ** troubles++, LONGEST_REST_TICKS) - 1;
          }
        } finally {
          running = false;
          if (again) {
            again = false;
            void run(true);
          }
        }
      };
      // Signing in or resuming while a light round is under way still gets
      // its full sync, right after.
      const start = () => {
        if (running) again = true;
        return run(true);
      };
      runAutoSync = start;
      timer = setInterval(() => {
        ticks++;
        if (resting > 0) resting--;
        else void run(ticks % FULL_SYNC_EVERY === 0);
      }, intervalMs);
      timer.unref?.();
      return start();
    },

    stopAutoSync() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      runAutoSync = undefined;
    },
  };

  return client;
}

function isAllowedLoopbackHost(host) {
  const match = LOOPBACK_HOST_RE.exec(String(host || '').trim());
  if (!match) return false;
  if (!match[1]) return true;
  const port = Number(match[1]);
  return match[1] === String(port) && port >= 1 && port <= 65_535;
}

export function isAllowedLoopbackOrigin(origin, allowedOrigins = null) {
  if (typeof origin !== 'string' || !origin) return false;
  if (allowedOrigins && !allowedOrigins.has(origin)) return false;
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(origin);
  if (!match) return false;
  const port = Number(match[1]);
  return match[1] === String(port) && port >= 1 && port <= 65_535;
}

function loopbackCorsHeaders(origin, allowedOrigins) {
  if (origin && isAllowedLoopbackOrigin(origin, allowedOrigins)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Usage-Hub-Local',
      Vary: 'Origin',
    };
  }
  return { Vary: 'Origin' };
}

function sendJson(res, status, payload, origin = '', allowedOrigins = null, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...loopbackCorsHeaders(origin, allowedOrigins),
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function readLocalBody(req, maxBytes = MAX_LOCAL_BODY_BYTES) {
  const declared = req.headers?.['content-length'];
  if (declared !== undefined) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0 || length > maxBytes) {
      throw new CloudSyncError('Payload too large', 413, 'payload_too_large');
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new CloudSyncError('Payload too large', 413, 'payload_too_large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function parseLocalJson(bytes) {
  if (!bytes.length) return {};
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (!isPlainObject(parsed)) {
      throw new CloudSyncError('JSON body must be an object', 400, 'invalid_json');
    }
    return parsed;
  } catch (error) {
    if (error instanceof CloudSyncError) throw error;
    throw new CloudSyncError('Invalid JSON payload', 400, 'invalid_json');
  }
}

// Left out, quota syncs with the sign-in. Anything but a plain yes is a no.
function quotaChoice(body) {
  return body.includeQuota === undefined ? undefined : body.includeQuota === true;
}

let defaultClient = null;
function getDefaultClient(env) {
  if (!defaultClient || env !== process.env) {
    const instance = createCloudSyncClient({ env });
    if (env === process.env) defaultClient = instance;
    return instance;
  }
  return defaultClient;
}

/**
 * Pluggable loopback-only HTTP handler for `/api/cloud-sync/*`.
 * Returns `true` if the request targeted `/api/cloud-sync/*` and was handled,
 * or `false` so the caller (`collector/server.mjs`) can continue normal routing.
 */
export async function handleCloudSyncRequest(req, res, ctx = {}) {
  const rawUrl = req.url || '';
  if (!rawUrl.startsWith('/api/cloud-sync/') && rawUrl !== '/api/cloud-sync' && !rawUrl.startsWith('/api/cloud-sync?')) {
    return false;
  }

  const origin = req.headers?.origin || '';
  let allowedOrigins = ctx.allowedOrigins ?? null;

  // Enforce strict loopback peer + Host header to block DNS rebinding and LAN access.
  const remoteAddress = req.socket?.remoteAddress;
  if (!LOCAL_PEERS.has(remoteAddress) || !isAllowedLoopbackHost(req.headers?.host)) {
    sendJson(res, 403, { error: 'host_not_allowed' }, origin, allowedOrigins);
    return true;
  }

  let url;
  try {
    if (!rawUrl.startsWith('/')) throw new Error('invalid url');
    url = new URL(`http://${req.headers.host}${rawUrl}`);
  } catch {
    sendJson(res, 400, { error: 'bad_request' }, origin, allowedOrigins);
    return true;
  }

  // Trusted dashboard origins are explicit. Arbitrary local web servers must
  // not be able to read account data or change sync settings.
  if (allowedOrigins && origin === url.origin) allowedOrigins = new Set([url.origin]);
  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  // The browser comes back from the sign-in service as a cross-site
  // navigation. Only a whole page may do that, never a frame, image or
  // script, and the one-time nonce decides whether it is ours.
  const returning = req.method === 'GET' && !origin &&
    [OAUTH_CALLBACK_PATH, OAUTH_DONE_PATH].includes(url.pathname) &&
    ['navigate', undefined].includes(req.headers?.['sec-fetch-mode']) &&
    ['document', undefined].includes(req.headers?.['sec-fetch-dest']);
  if ((origin && !isAllowedLoopbackOrigin(origin, allowedOrigins)) || (secFetchSite === 'cross-site' && !returning)) {
    sendJson(res, 403, { error: 'origin_not_allowed' }, '', allowedOrigins);
    return true;
  }

  if (req.method === 'OPTIONS') {
    if (origin && !isAllowedLoopbackOrigin(origin, allowedOrigins)) {
      sendJson(res, 403, { error: 'origin_not_allowed' }, '', allowedOrigins);
      return true;
    }
    res.writeHead(204, loopbackCorsHeaders(origin, allowedOrigins));
    res.end();
    return true;
  }

  const pathname = url.pathname;
  if (!Object.hasOwn(ROUTE_METHODS, pathname)) {
    sendJson(res, 404, { error: 'not_found' }, origin, allowedOrigins);
    return true;
  }

  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const expectedMethods = ROUTE_METHODS[pathname].split(', ');
  if (!expectedMethods.includes(req.method)) {
    sendJson(res, 405, { error: 'method_not_allowed' }, origin, allowedOrigins, {
      Allow: ROUTE_METHODS[pathname],
    });
    return true;
  }

  // CSRF guard on all POST /api/cloud-sync/* endpoints:
  // requires non-cross-site + (exact same-origin OR explicit X-Usage-Hub-Local: sync).
  if (method === 'POST') {
    const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
    const csrfHeader = req.headers?.[CLOUD_SYNC_CSRF_HEADER];
    const isSameOrigin = Boolean(origin) && origin === url.origin;
    const hasCsrfHeader = csrfHeader === CLOUD_SYNC_CSRF_VALUE;
    if (secFetchSite === 'cross-site' || (!isSameOrigin && !hasCsrfHeader)) {
      sendJson(res, 403, { error: 'csrf_blocked' }, origin, allowedOrigins);
      return true;
    }
  }

  const env = ctx.env ?? process.env;
  const client =
    ctx.client ??
    (ctx.stateFile || ctx.fetch || ctx.allowLocalHttp || ctx.now || ctx.canUseCloud
      ? createCloudSyncClient({
          env,
          stateFile: ctx.stateFile,
          fetchImpl: ctx.fetch ?? fetch,
          canUseCloud: ctx.canUseCloud,
          allowLocalHttp: Boolean(ctx.allowLocalHttp),
          now: ctx.now ?? (() => Date.now()),
        })
      : getDefaultClient(env));

  try {
    // A page in the browser is kept out by now, another program is not.
    const bytes = method === 'GET' ? null : await readLocalBody(req);
    const refused = bytes && await keyRefusal(req, bytes, env);
    if (refused) {
      sendJson(res, refused.status, { error: refused.code, message: refused.message }, origin, allowedOrigins);
      return true;
    }

    if (method === 'GET' && pathname === '/api/cloud-sync/status') {
      const status = await client.getStatus();
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          ...loopbackCorsHeaders(origin, allowedOrigins),
        });
        res.end();
        return true;
      }
      sendJson(res, 200, status, origin, allowedOrigins);
      return true;
    }

    if (pathname === OAUTH_CALLBACK_PATH) {
      let outcome;
      try {
        const { status } = await client.finishOAuth({
          state: url.searchParams.get('state'),
          code: url.searchParams.get('code'),
          provider: url.searchParams.get('provider'),
          refused: url.searchParams.has('error'),
        });
        outcome = status.paused ? '?paused=1' : '';
      } catch {
        outcome = '?failed=1';
      }
      // Move on at once, so the code stays out of the address bar and history.
      res.writeHead(303, {
        Location: OAUTH_DONE_PATH + outcome,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end();
      return true;
    }

    if (pathname === OAUTH_DONE_PATH) {
      const outcome = ['failed', 'paused'].find((name) => url.searchParams.has(name)) ?? 'done';
      signInPage(res, { outcome, languages: req.headers?.['accept-language'] });
      return true;
    }

    if (method === 'GET' && pathname === '/api/cloud-sync/providers') {
      const providers = await client.getProviders({
        origin: url.searchParams.get('origin') ?? undefined,
      });
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          ...loopbackCorsHeaders(origin, allowedOrigins),
        });
        res.end();
        return true;
      }
      sendJson(res, 200, providers, origin, allowedOrigins);
      return true;
    }

    if (method === 'GET' && pathname === '/api/cloud-sync/merged') {
      const localRows =
        typeof ctx.readLocalLeagueRows === 'function' ? await ctx.readLocalLeagueRows() : null;
      const merged = await client.readMergedLeagueRows(localRows, { includeQuota: url.searchParams.get('includeQuota') === '1' });
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          ...loopbackCorsHeaders(origin, allowedOrigins),
        });
        res.end();
        return true;
      }
      sendJson(res, 200, merged, origin, allowedOrigins);
      return true;
    }

    const body = parseLocalJson(bytes);

    if (pathname === '/api/cloud-sync/oauth/start') {
      const result = await client.startOAuth({
        provider: body.provider,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: quotaChoice(body),
      }, url.origin);
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/oauth/cancel') {
      sendJson(res, 200, client.cancelOAuth(), origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/refresh') {
      const result = await client.refresh({ readLocalQuotaHourly: ctx.readLocalQuotaHourly });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/register') {
      const result = await client.register({
        handle: body.handle,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: quotaChoice(body),
      });
      sendJson(res, 201, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/link') {
      const result = await client.link({
        handle: body.handle,
        recoveryCode: body.recoveryCode,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: quotaChoice(body),
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/github/exchange') {
      const result = await client.exchangeGitHub({
        handoffCode: body.handoffCode,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: quotaChoice(body),
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/google/exchange') {
      const result = await client.exchangeGoogle({
        handoffCode: body.handoffCode,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: quotaChoice(body),
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/email/start') {
      const result = await client.startEmailAuth({
        email: body.email,
        handle: body.handle,
        origin: body.origin,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/email/verify') {
      const result = await client.verifyEmailAuth({
        email: body.email,
        code: body.code,
        handle: body.handle,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: quotaChoice(body),
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/sync') {
      const result = await client.sync({
        readLocalLeagueRows: ctx.readLocalLeagueRows,
        readLocalQuotaHourly: ctx.readLocalQuotaHourly,
        publishLeaderboard: body.publishLeaderboard,
        periods: body.periods,
        rooms: body.rooms,
        includeDaily: body.includeDaily === true,
        includeQuota: body.includeQuota,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/replace') {
      const result = await client.replaceUsage({
        readLocalLeagueRows: ctx.readLocalLeagueRows,
        replace: body.replace === true,
        expectedTokens: body.expectedTokens,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/handle') {
      const result = await client.updateHandle({
        handle: body.handle,
        useAccountName: body.useAccountName === true,
        anonymous: body.anonymous === true,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/settings') {
      // The app reports a mode without the cloud. If the mode has changed
      // back by the time this arrives, sync has already resumed.
      if (body.suspend === true) {
        const status = await client.getStatus();
        if (status.cloudAllowed) {
          sendJson(res, 200, { ok: true, status }, origin, allowedOrigins);
          return true;
        }
      }
      const result = await client.updateSettings({
        autoSync: body.autoSync,
        includeQuota: body.includeQuota,
        autoPublishLeaderboard: body.autoPublishLeaderboard ?? body.autoPublishLeague,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        suspend: body.suspend === true,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/devices/remove') {
      const result = await client.removeDevice({ deviceId: body.deviceId });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/disconnect') {
      const result = await client.disconnect({
        deleteCloudAccount: body.deleteCloudAccount === true,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    sendJson(res, 404, { error: 'not_found' }, origin, allowedOrigins);
    return true;
  } catch (error) {
    const status = error instanceof CloudSyncError && error.status >= 400 && error.status < 600 ? error.status : 500;
    const code = error instanceof CloudSyncError ? error.code : 'cloud_sync_error';
    const message = withoutLocalDetails(error?.message || 'Cloud sync operation failed');
    const extra = error instanceof CloudSyncError && error.details ? error.details : {};
    sendJson(res, status, { error: code, message, problem: problemOf(error) ?? undefined, ...extra }, origin, allowedOrigins);
    return true;
  }
}
