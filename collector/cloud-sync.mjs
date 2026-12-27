import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { splitAccountId } from './accounts.mjs';
import { day, modelBucket, periods as leaguePeriods, sources } from './league/stats.mjs';
import { withoutLocalDetails } from './outbound-snapshot.mjs';
import { HUB_VERSION } from './shared.mjs';

export const DEFAULT_CLOUD_SYNC_ORIGIN = 'https://league-api.sailinglabs.ai';
export const CLOUD_SYNC_CSRF_HEADER = 'x-usage-hub-local';
export const CLOUD_SYNC_CSRF_VALUE = 'sync';

const MAX_LOCAL_BODY_BYTES = 64 * 1024;
const MAX_REMOTE_BODY_BYTES = 8 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 15_000;
const PROVIDERS_TIMEOUT_MS = 5_000;
const PUSH_BATCH_SIZE = 400;
const MAX_TOKENS = 1_000_000_000_000;
const EARLIEST_DATE = '2020-01-01';
const EARLIEST_HOUR_BUCKET = Math.floor(Date.UTC(2020, 0, 1) / 3_600_000);
const AUTO_SYNC_INTERVAL_MS = 15 * 60_000;

const LOCAL_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const WINDOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const UNIT_RE = /^[A-Za-z0-9$€£¥%/_-]{1,16}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const FORBIDDEN_LABEL_RE = /(?:\/|\\|@|\.local\b|\b(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|eyJ|bearer\s+))/i;
const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const EMAIL_OTP_CODE_RE = /^\d{6}$/;

const ROUTE_METHODS = {
  '/api/cloud-sync/status': 'GET, HEAD',
  '/api/cloud-sync/providers': 'GET, HEAD',
  '/api/cloud-sync/merged': 'GET, HEAD',
  '/api/cloud-sync/register': 'POST',
  '/api/cloud-sync/link': 'POST',
  '/api/cloud-sync/github/exchange': 'POST',
  '/api/cloud-sync/google/exchange': 'POST',
  '/api/cloud-sync/email/start': 'POST',
  '/api/cloud-sync/email/verify': 'POST',
  '/api/cloud-sync/sync': 'POST',
  '/api/cloud-sync/settings': 'POST',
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
  return parsed.origin;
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
 */
export function sanitizeDailyUsageRow(row, accountId, now = Date.now()) {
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
  const model = modelBucket(rawModel);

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

  const hasKnownSplit =
    row.totalTokens !== undefined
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

export function sanitizeDailyUsageRows(rows, accountId, now = Date.now()) {
  if (!Array.isArray(rows)) return [];
  const deduped = new Map();
  for (const raw of rows) {
    const clean = sanitizeDailyUsageRow(raw, accountId, now);
    if (!clean) continue;
    const dedupKey = `${clean.utcDate}|${clean.source}|${clean.model}|${clean.sessionHash}`;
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
 * Strips personal account suffixes (e.g. claude--work -> claude) and any non-allowlisted fields.
 */
export function sanitizeQuotaHourlyRows(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return [];
  const maxHourBucket = Math.floor((now + 86_400_000) / 3_600_000);
  const byBucket = new Map();

  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const rawProvider = typeof row.providerId === 'string' ? row.providerId : row.provider_id;
    const baseProvider = splitAccountId(String(rawProvider ?? '').trim().toLowerCase()).base;
    if (!PROVIDER_ID_RE.test(baseProvider) || baseProvider.includes('--')) continue;

    const windowId = String(row.windowId ?? row.window_id ?? '').trim();
    if (!WINDOW_ID_RE.test(windowId)) continue;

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

    const bucketKey = `${baseProvider}|${windowId}|${hourBucket}`;
    const existing = byBucket.get(bucketKey);
    if (!existing || timestampMs >= existing.timestampMs) {
      byBucket.set(bucketKey, {
        timestampMs,
        value: {
          providerId: baseProvider,
          windowId,
          hourBucket,
          usedPercent,
          remainingValue,
          unit,
          resetsAt,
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

/**
 * Fallback reader that reads retained local League checkpoints (~/.usage-hub/league-history/*.json)
 * when the caller does not supply a custom `readLocalLeagueRows` callback.
 */
export async function readLocalRetainedLeagueRows(env = process.env) {
  const home = env?.HOME || homedir();
  const dir = join(home, '.usage-hub', 'league-history');
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const collected = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry.name), 'utf8'));
      if (Array.isArray(parsed?.report?.rows)) {
        collected.push(...parsed.report.rows);
      }
    } catch {
      // Skip unreadable or corrupt checkpoint files.
    }
  }
  return collected;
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
    provider: null,
    avatarUrl: null,
    deviceId: null,
    deviceLabel: defaultDeviceLabel(),
    sessionToken: null,
    expiresAt: null,
    autoSync: false,
    autoPublishLeaderboard: false,
    lastSyncAt: null,
    lastError: null,
    devices: [],
    cloudRows: [],
    cloudQuotaHourly: [],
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
    return {
      ...base,
      enabled: raw.enabled === true,
      origin: typeof raw.origin === 'string' ? raw.origin : base.origin,
      accountId: typeof raw.accountId === 'string' ? raw.accountId : null,
      handle: typeof raw.handle === 'string' ? raw.handle : null,
      provider: typeof raw.provider === 'string' ? raw.provider : null,
      avatarUrl: typeof raw.avatarUrl === 'string' ? raw.avatarUrl : null,
      deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : null,
      deviceLabel: sanitizeDeviceLabel(raw.deviceLabel) || base.deviceLabel,
      sessionToken: typeof raw.sessionToken === 'string' ? raw.sessionToken : null,
      expiresAt: Number.isSafeInteger(raw.expiresAt) ? raw.expiresAt : null,
      autoSync: raw.autoSync === true,
      autoPublishLeaderboard: raw.autoPublishLeaderboard === true,
      lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      devices: Array.isArray(raw.devices) ? raw.devices : [],
      cloudRows: Array.isArray(raw.cloudRows) ? raw.cloudRows : [],
      cloudQuotaHourly: Array.isArray(raw.cloudQuotaHourly) ? raw.cloudQuotaHourly : [],
      mergedSummary: isPlainObject(raw.mergedSummary) ? raw.mergedSummary : null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return base;
    return base;
  }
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
      const { done, value } = await reader.read();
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

export function publicSyncStatus(state) {
  return {
    connected: Boolean(state.enabled && state.sessionToken && state.accountId),
    enabled: Boolean(state.enabled),
    origin: state.origin,
    handle: state.handle,
    provider: state.provider,
    avatarUrl: state.avatarUrl,
    deviceId: state.deviceId,
    deviceLabel: state.deviceLabel,
    autoSync: Boolean(state.autoSync),
    autoPublishLeaderboard: Boolean(state.autoPublishLeaderboard),
    lastSyncAt: state.lastSyncAt,
    lastError: state.lastError,
    devices: Array.isArray(state.devices) ? state.devices : [],
    mergedSummary: state.mergedSummary ?? null,
  };
}

export function createCloudSyncClient({
  env = process.env,
  stateFile = null,
  fetchImpl = fetch,
  allowLocalHttp = false,
  now = () => Date.now(),
} = {}) {
  const filePath = resolveStatePath(env, stateFile);
  let queue = Promise.resolve();
  let timer = null;

  function serialize(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function remoteCall(origin, path, { method = 'GET', token = null, body = undefined, timeoutMs = REMOTE_TIMEOUT_MS } = {}) {
    const safeOrigin = normalizeCloudSyncOrigin(origin, { env, allowLocalHttp });
    const headers = {
      Accept: 'application/json',
      'User-Agent': `AI-Usage-Dashboard/${HUB_VERSION}`,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    let serializedBody;
    if (body !== undefined) {
      serializedBody = JSON.stringify(body);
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
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CloudSyncError(
        withoutLocalDetails(`Cloud sync request failed: ${error?.message || 'network error'}`),
        502,
        'network_error',
      );
    }

    const payload = await readBoundedResponseJson(response).catch((error) => {
      if (!response.ok) return { error: `HTTP ${response.status}` };
      throw error;
    });

    if (!response.ok) {
      const msg = typeof payload?.error === 'string' ? payload.error : `Cloud sync returned HTTP ${response.status}`;
      const details = {};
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
    return payload;
  }

  async function pullInternal(state, { since = null, includeQuota = false } = {}) {
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (includeQuota) params.set('includeQuota', '1');
    const query = params.toString();
    const pulled = await remoteCall(state.origin, `/v1/sync/pull${query ? `?${query}` : ''}`, {
      method: 'GET',
      token: state.sessionToken,
    });
    const currentNow = now();
    const cleanRows = sanitizeDailyUsageRows(pulled.mergedRows ?? [], state.accountId, currentNow);
    const cleanQuota = includeQuota
      ? sanitizeQuotaHourlyRows(pulled.quotaHourly ?? [], currentNow)
      : state.cloudQuotaHourly;

    const nextState = {
      ...state,
      handle: typeof pulled.account?.handle === 'string' ? pulled.account.handle : state.handle,
      provider: typeof pulled.account?.provider === 'string' ? pulled.account.provider : state.provider,
      avatarUrl: pulled.account?.avatarUrl ?? state.avatarUrl,
      devices: Array.isArray(pulled.devices) ? pulled.devices : state.devices,
      cloudRows: cleanRows,
      cloudQuotaHourly: cleanQuota,
      mergedSummary: summarizeDailyRows(cleanRows),
      lastSyncAt: new Date(currentNow).toISOString(),
      lastError: null,
    };
    await atomicWriteJson(filePath, nextState);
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

  const client = {
    stateFile: filePath,

    async getStatus() {
      const state = await readStateFile(filePath, env);
      return publicSyncStatus(state);
    },

    async getProviders({ origin } = {}) {
      const state = await readStateFile(filePath, env);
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

    async readMergedLeagueRows(localRows = null) {
      const state = await readStateFile(filePath, env);
      const local = Array.isArray(localRows) ? localRows : await readLocalRetainedLeagueRows(env);
      const merged = mergeCloudAndLocalRows({
        localRows: local,
        cloudRows: state.enabled ? state.cloudRows : [],
        accountId: state.accountId,
        now: now(),
      });
      return {
        ...merged,
        connected: Boolean(state.enabled && state.sessionToken && state.accountId),
        devices: state.enabled ? state.devices : [],
      };
    },

    register({ handle, deviceLabel, origin } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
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

        const nextState = {
          ...current,
          enabled: true,
          origin: safeOrigin,
          accountId: result.account?.id ?? null,
          handle: result.account?.handle ?? handle.trim(),
          provider: result.account?.provider ?? 'recovery',
          avatarUrl: result.account?.avatarUrl ?? null,
          deviceId: result.deviceId ?? result.device?.id ?? null,
          deviceLabel: result.device?.label ?? safeLabel,
          sessionToken: result.sessionToken ?? null,
          expiresAt: result.expiresAt ?? null,
          lastError: null,
          devices: result.device ? [{ ...result.device, current: true }] : [],
          cloudRows: [],
          cloudQuotaHourly: [],
          mergedSummary: summarizeDailyRows([]),
        };
        await atomicWriteJson(filePath, nextState);
        return {
          ok: true,
          status: publicSyncStatus(nextState),
          recoveryCode: result.recoveryCode,
        };
      });
    },

    link({ handle, recoveryCode, deviceLabel, origin, includeQuota = false } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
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

        const connectedState = {
          ...current,
          enabled: true,
          origin: safeOrigin,
          accountId: result.account?.id ?? null,
          handle: result.account?.handle ?? handle.trim(),
          provider: result.account?.provider ?? 'recovery',
          avatarUrl: result.account?.avatarUrl ?? null,
          deviceId: result.deviceId ?? result.device?.id ?? null,
          deviceLabel: result.device?.label ?? safeLabel,
          sessionToken: result.sessionToken ?? null,
          expiresAt: result.expiresAt ?? null,
          lastError: null,
        };
        await atomicWriteJson(filePath, connectedState);

        // Immediately restore cloud history on the newly linked device.
        const pulled = await pullInternal(connectedState, { includeQuota });
        return {
          ok: true,
          status: publicSyncStatus(pulled.state),
          pull: pulled.pull,
        };
      });
    },

    exchangeGitHub({ handoffCode, deviceLabel, origin, includeQuota = false } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
        const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
        const safeLabel = sanitizeDeviceLabel(deviceLabel, current.deviceLabel);
        if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
        if (typeof handoffCode !== 'string' || !handoffCode.trim()) {
          throw new CloudSyncError('handoffCode is required', 400, 'invalid_handoff');
        }

        const result = await remoteCall(safeOrigin, '/v1/auth/github/exchange', {
          method: 'POST',
          body: {
            handoffCode: handoffCode.trim(),
            deviceLabel: safeLabel,
            platform: runtimePlatform(),
          },
        });

        const connectedState = {
          ...current,
          enabled: true,
          origin: safeOrigin,
          accountId: result.account?.id ?? null,
          handle: result.account?.handle ?? null,
          provider: result.account?.provider ?? 'github',
          avatarUrl: result.account?.avatarUrl ?? null,
          deviceId: result.deviceId ?? result.device?.id ?? null,
          deviceLabel: result.device?.label ?? safeLabel,
          sessionToken: result.sessionToken ?? null,
          expiresAt: result.expiresAt ?? null,
          lastError: null,
        };
        await atomicWriteJson(filePath, connectedState);

        const pulled = await pullInternal(connectedState, { includeQuota });
        return {
          ok: true,
          status: publicSyncStatus(pulled.state),
          pull: pulled.pull,
        };
      });
    },

    exchangeGoogle({ handoffCode, deviceLabel, origin, includeQuota = false } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
        const safeOrigin = normalizeCloudSyncOrigin(origin ?? current.origin, { env, allowLocalHttp });
        const safeLabel = sanitizeDeviceLabel(deviceLabel, current.deviceLabel);
        if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
        if (typeof handoffCode !== 'string' || !handoffCode.trim()) {
          throw new CloudSyncError('handoffCode is required', 400, 'invalid_handoff');
        }

        const result = await remoteCall(safeOrigin, '/v1/auth/google/exchange', {
          method: 'POST',
          body: {
            handoffCode: handoffCode.trim(),
            deviceLabel: safeLabel,
            platform: runtimePlatform(),
          },
        });

        const connectedState = {
          ...current,
          enabled: true,
          origin: safeOrigin,
          accountId: result.account?.id ?? null,
          handle: result.account?.handle ?? null,
          provider: result.account?.provider ?? 'google',
          avatarUrl: result.account?.avatarUrl ?? null,
          deviceId: result.deviceId ?? result.device?.id ?? null,
          deviceLabel: result.device?.label ?? safeLabel,
          sessionToken: result.sessionToken ?? null,
          expiresAt: result.expiresAt ?? null,
          lastError: null,
        };
        await atomicWriteJson(filePath, connectedState);

        const pulled = await pullInternal(connectedState, { includeQuota });
        return {
          ok: true,
          status: publicSyncStatus(pulled.state),
          pull: pulled.pull,
        };
      });
    },

    startEmailAuth({ email, handle, origin } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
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

    verifyEmailAuth({ email, code, handle, deviceLabel, origin, includeQuota = false } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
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
        const connectedState = {
          ...current,
          enabled: true,
          origin: safeOrigin,
          accountId: result.account?.id ?? null,
          handle: result.account?.handle ?? null,
          provider: result.account?.provider ?? 'email',
          avatarUrl: result.account?.avatarUrl ?? null,
          deviceId: result.deviceId ?? result.device?.id ?? null,
          deviceLabel: result.device?.label ?? safeLabel,
          sessionToken: result.sessionToken ?? null,
          expiresAt: result.expiresAt ?? null,
          lastError: null,
        };
        await atomicWriteJson(filePath, connectedState);

        const pulled = await pullInternal(connectedState, { includeQuota });
        return {
          ok: true,
          status: publicSyncStatus(pulled.state),
          pull: pulled.pull,
        };
      });
    },

    sync({
      readLocalLeagueRows = null,
      readLocalQuotaHourly = null,
      publishLeaderboard = undefined,
      periods = undefined,
      rooms = undefined,
      includeDaily = false,
      includeQuota = false,
    } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
        if (!current.enabled || !current.sessionToken || !current.accountId) {
          return {
            ok: false,
            skipped: true,
            reason: 'not_connected',
            status: publicSyncStatus(current),
          };
        }

        let latestState = current;
        try {
          const currentNow = now();
          const rawDaily =
            typeof readLocalLeagueRows === 'function'
              ? await readLocalLeagueRows()
              : await readLocalRetainedLeagueRows(env);
          const rawQuota =
            typeof readLocalQuotaHourly === 'function' ? await readLocalQuotaHourly() : [];

          const sanitizedDaily = sanitizeDailyUsageRows(rawDaily, current.accountId, currentNow);
          const sanitizedQuota = sanitizeQuotaHourlyRows(rawQuota, currentNow);

          let acceptedDaily = 0;
          let acceptedQuota = 0;

          // Push daily rows & quota rows in bounded batches (always at least one heartbeat push).
          const dailyChunks = [];
          for (let i = 0; i < sanitizedDaily.length; i += PUSH_BATCH_SIZE) {
            dailyChunks.push(sanitizedDaily.slice(i, i + PUSH_BATCH_SIZE));
          }
          const quotaChunks = [];
          for (let i = 0; i < sanitizedQuota.length; i += PUSH_BATCH_SIZE) {
            quotaChunks.push(sanitizedQuota.slice(i, i + PUSH_BATCH_SIZE));
          }
          const rounds = Math.max(1, dailyChunks.length, quotaChunks.length);
          for (let i = 0; i < rounds; i += 1) {
            const pushed = await remoteCall(current.origin, '/v1/sync/push', {
              method: 'POST',
              token: current.sessionToken,
              body: {
                dailyUsage: dailyChunks[i] ?? [],
                quotaHourly: quotaChunks[i] ?? [],
                ...(i === 0 ? { deviceLabel: current.deviceLabel } : {}),
              },
            });
            acceptedDaily += pushed.acceptedDaily ?? 0;
            acceptedQuota += pushed.acceptedQuota ?? 0;
          }

          const pulled = await pullInternal(current, { includeQuota });
          latestState = pulled.state;

          const shouldPublish =
            typeof publishLeaderboard === 'boolean'
              ? publishLeaderboard
              : current.autoPublishLeaderboard === true;
          let publishResult = null;
          if (shouldPublish) {
            const targetPeriods =
              Array.isArray(periods) && periods.length > 0
                ? periods
                : leaguePeriods(currentNow).slice(0, 2);
            const targetRooms = Array.isArray(rooms) && rooms.length > 0 ? rooms : ['open'];
            publishResult = await remoteCall(current.origin, '/v1/sync/leaderboard/publish', {
              method: 'POST',
              token: current.sessionToken,
              body: {
                periods: targetPeriods,
                rooms: targetRooms,
                includeDaily: Boolean(includeDaily),
              },
            });
          }

          return {
            ok: true,
            status: publicSyncStatus(pulled.state),
            push: {
              acceptedDaily,
              acceptedQuota,
              sanitizedDailyCount: sanitizedDaily.length,
              sanitizedQuotaCount: sanitizedQuota.length,
            },
            pull: pulled.pull,
            publish: publishResult,
          };
        } catch (error) {
          const sanitizedMsg = withoutLocalDetails(error?.message || 'Sync failed');
          const revoked = error instanceof CloudSyncError && error.status === 401;
          const failedState = {
            ...latestState,
            ...(revoked ? { enabled: false, sessionToken: null } : {}),
            lastError: sanitizedMsg,
          };
          await atomicWriteJson(filePath, failedState);
          throw error;
        }
      });
    },

    updateSettings({ autoSync, autoPublishLeaderboard, deviceLabel } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
        const next = { ...current };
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
          next.autoPublishLeaderboard = autoPublishLeaderboard;
        }
        if (deviceLabel !== undefined) {
          const safeLabel = sanitizeDeviceLabel(deviceLabel);
          if (!safeLabel) throw new CloudSyncError('Invalid device label', 400, 'invalid_device_label');
          next.deviceLabel = safeLabel;
        }
        await atomicWriteJson(filePath, next);
        return {
          ok: true,
          status: publicSyncStatus(next),
        };
      });
    },

    disconnect({ deleteCloudAccount = false } = {}) {
      return serialize(async () => {
        const current = await readStateFile(filePath, env);
        let deletedCloudAccount = false;
        if (current.enabled && current.sessionToken) {
          if (deleteCloudAccount === true) {
            await remoteCall(current.origin, '/v1/auth/account', {
              method: 'DELETE',
              token: current.sessionToken,
            });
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
        await atomicWriteJson(filePath, cleared);
        return {
          ok: true,
          deletedCloudAccount,
          status: publicSyncStatus(cleared),
        };
      });
    },

    startAutoSync(ctx = {}, intervalMs = AUTO_SYNC_INTERVAL_MS) {
      if (timer) return;
      timer = setInterval(async () => {
        try {
          const state = await readStateFile(filePath, env);
          if (!state.enabled || !state.autoSync || !state.sessionToken) return;
          await client.sync(ctx);
        } catch {
          // Recorded in state.lastError; never crash background loop.
        }
      }, intervalMs);
      timer.unref?.();
    },

    stopAutoSync() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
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

function isAllowedLoopbackOrigin(origin, allowedOrigins = null) {
  if (typeof origin !== 'string' || !origin) return false;
  if (allowedOrigins && allowedOrigins.has(origin)) return true;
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

async function readLocalJsonBody(req, maxBytes = MAX_LOCAL_BODY_BYTES) {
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
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!isPlainObject(parsed)) {
      throw new CloudSyncError('JSON body must be an object', 400, 'invalid_json');
    }
    return parsed;
  } catch (error) {
    if (error instanceof CloudSyncError) throw error;
    throw new CloudSyncError('Invalid JSON payload', 400, 'invalid_json');
  }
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
  const allowedOrigins = ctx.allowedOrigins ?? null;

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

  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if ((origin && !isAllowedLoopbackOrigin(origin, allowedOrigins)) || secFetchSite === 'cross-site') {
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
    (ctx.stateFile || ctx.fetch || ctx.allowLocalHttp || ctx.now
      ? createCloudSyncClient({
          env,
          stateFile: ctx.stateFile,
          fetchImpl: ctx.fetch ?? fetch,
          allowLocalHttp: Boolean(ctx.allowLocalHttp),
          now: ctx.now ?? (() => Date.now()),
        })
      : getDefaultClient(env));

  try {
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
      const merged = await client.readMergedLeagueRows(localRows);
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

    const body = await readLocalJsonBody(req);

    if (pathname === '/api/cloud-sync/register') {
      const result = await client.register({
        handle: body.handle,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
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
        includeQuota: body.includeQuota === true,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/github/exchange') {
      const result = await client.exchangeGitHub({
        handoffCode: body.handoffCode,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: body.includeQuota === true,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/google/exchange') {
      const result = await client.exchangeGoogle({
        handoffCode: body.handoffCode,
        deviceLabel: body.deviceLabel ?? body.deviceName,
        origin: body.origin,
        includeQuota: body.includeQuota === true,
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
        includeQuota: body.includeQuota === true,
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
        includeQuota: body.includeQuota === true,
      });
      sendJson(res, 200, result, origin, allowedOrigins);
      return true;
    }

    if (pathname === '/api/cloud-sync/settings') {
      const result = await client.updateSettings({
        autoSync: body.autoSync,
        autoPublishLeaderboard: body.autoPublishLeaderboard ?? body.autoPublishLeague,
        deviceLabel: body.deviceLabel ?? body.deviceName,
      });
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
    sendJson(res, status, { error: code, message, ...extra }, origin, allowedOrigins);
    return true;
  }
}
