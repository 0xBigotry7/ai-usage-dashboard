import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CLOUD_SYNC_ORIGIN,
  normalizeCloudSyncOrigin,
  readLocalRetainedLeagueRows,
  sanitizeDailyUsageRows,
  sanitizeQuotaHourlyRows,
} from './cloud-sync.mjs';
import { withoutLocalDetails } from './outbound-snapshot.mjs';

export const CLI_INSPECT_COMMAND = 'npx ai-usage-hub inspect-outbound';
export const MAX_RECENT_UPLOADS = 20;
export const MAX_PREVIEW_ROWS = 100;
export const MAX_PREVIEW_BYTES = 200 * 1024;
const MAX_RECENT_PAYLOAD_BYTES = 32 * 1024;
const THIRTY_ONE_DAYS_MS = 31 * 86_400_000;
const INSPECT_FETCH_TIMEOUT_MS = 1_500;

const LOCAL_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

const PROMPT_KEYS = new Set([
  'prompt',
  'prompts',
  'messages',
  'content',
  'contents',
  'text',
  'transcript',
  'transcripts',
  'response',
  'responses',
  'completion',
  'completions',
  'user_prompt',
  'userprompt',
  'system_prompt',
  'systemprompt',
  'prompt_text',
  'prompttext',
  'chat_messages',
  'chatmessages',
  'chat_history',
  'chathistory',
]);

const API_KEY_KEYS = new Set([
  'apikey',
  'api_key',
  'apitoken',
  'api_token',
  'refreshtoken',
  'refresh_token',
  'accesstoken',
  'access_token',
  'sessiontoken',
  'session_token',
  'recoverycode',
  'recovery_code',
  'handoffcode',
  'handoff_code',
  'oauthtoken',
  'oauth_token',
  'oauth',
  'authorization',
  'auth_token',
  'authtoken',
  'client_secret',
  'clientsecret',
  'private_key',
  'privatekey',
  'ingest_token',
  'ingesttoken',
  'bearer',
  'password',
  'secret',
  'cookie',
]);

const FILE_PATH_KEYS = new Set([
  'filepath',
  'file_path',
  'localpath',
  'local_path',
  'homedir',
  'home_dir',
  'cwd',
  'working_directory',
  'workingdirectory',
  'logpath',
  'log_path',
]);

const HOSTNAME_KEYS = new Set([
  'hostname',
  'host_name',
  'host',
  'machinename',
  'machine_name',
  'computername',
  'computer_name',
]);

const RAW_SESSION_ID_KEYS = new Set([
  'sessionid',
  'session_id',
  'rawsessionid',
  'raw_session_id',
  'rolloutid',
  'rollout_id',
  'conversationid',
  'conversation_id',
  'threadid',
  'thread_id',
]);

const SECRET_VALUE_PATTERNS = [
  /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{4,}/,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{6,}/,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{6,}/,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{6,}/,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{10,}/,
  /(?<![A-Za-z0-9])ya29\.[0-9A-Za-z._-]{8,}/,
  /(?<![A-Za-z0-9])xai-[A-Za-z0-9_-]{6,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/,
  /\b(?:oauth|refresh_?token|access_?token|session_?token|recovery_?code)\b/i,
];

const FILE_PATH_PATTERNS = [
  /(?:^|[\s"'(=:])\/Users\/[^\s"']*/i,
  /(?:^|[\s"'(=:])\/home\/[^\s"']*/i,
  /(?:^|[\s"'(=:])[A-Za-z]:\\Users\\[^\s"']*/i,
  /(?:^|[\s"'(=:])[A-Za-z]:\/Users\/[^\s"']*/i,
  /(?:^|[\s"'(=:])[A-Za-z]:\\[^\s"']+/,
  /(?:^|[\s"'/\\(=:])\.codex(?:[/\\]|$)/i,
  /(?:^|[\s"'/\\(=:])\.claude(?:[/\\]|$)/i,
  /(?:^|[\s"'/\\(=:])\.usage-hub(?:[/\\]|$)/i,
  /(?:^|[\s"'/\\(=:])\.kimi-code(?:[/\\]|$)/i,
  /(?:^|[\s"'(=:])file:\/\/[^\s"']+/i,
  /(?:^|[\s"'(=:])~[\\/][^\s"']*/,
];

const MDNS_HOST_RE = /(?<![A-Za-z0-9.-])[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.local\b/i;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

const HOSTNAME_ALLOWLIST = new Set([
  'localhost',
  'codex',
  'claude',
  'kimi',
  'grok',
  'muse',
  'deepseek',
  'openrouter',
  'antigravity',
  'opencode-go',
  'openai-api',
  'github-copilot',
  'other',
  'weekly',
  'daily',
  'hourly',
  'balance',
  'five_hour',
]);

const LOG_STRIP_KEYS = new Set([
  ...API_KEY_KEYS,
  'headers',
  'set-cookie',
  'setcookie',
  'token',
]);

const recentUploadBuffer = [];

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function escapeRegex(value) {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

function buildHostnamePatterns(rawHost) {
  const patterns = [MDNS_HOST_RE];
  if (typeof rawHost !== 'string') return patterns;
  const trimmed = rawHost.trim();
  const candidates = [];
  if (
    trimmed.length >= 4 &&
    !/^\d+$/.test(trimmed) &&
    !HOSTNAME_ALLOWLIST.has(trimmed.toLowerCase())
  ) {
    candidates.push(trimmed);
  }
  if (trimmed.toLowerCase().endsWith('.local')) {
    const short = trimmed.slice(0, -'.local'.length);
    if (
      short.length >= 4 &&
      !/^\d+$/.test(short) &&
      !HOSTNAME_ALLOWLIST.has(short.toLowerCase())
    ) {
      candidates.push(short);
    }
  }
  for (const name of candidates) {
    patterns.push(new RegExp(`(?<![A-Za-z0-9.-])${escapeRegex(name)}(?![A-Za-z0-9.-])`, 'i'));
  }
  return patterns;
}

function matchesAny(value, patterns) {
  return typeof value === 'string' && value.length > 0 && patterns.some((re) => re.test(value));
}

/**
 * Inspects a serialized outbound payload (recursive key + value scan) for
 * prompts, API keys/tokens, local file paths, machine hostnames, and raw session IDs.
 */
export function auditOutboundPayload(payload, { localHostname = hostname() } = {}) {
  if (payload === undefined) {
    return {
      passed: true,
      prompts: 0,
      apiKeys: 0,
      filePaths: 0,
      hostnames: 0,
      rawSessionIds: 0,
      checkedBytes: 0,
    };
  }

  let serialized;
  let root = payload;
  if (typeof payload === 'string') {
    serialized = payload;
    try {
      root = JSON.parse(payload);
    } catch {
      root = payload;
    }
  } else {
    serialized = JSON.stringify(payload) ?? '';
  }

  const checkedBytes = Buffer.byteLength(serialized, 'utf8');
  const hostPatterns = buildHostnamePatterns(localHostname);
  const seen = new WeakSet();

  let prompts = 0;
  let apiKeys = 0;
  let filePaths = 0;
  let hostnames = 0;
  let rawSessionIds = 0;

  function inspectStringValue(str, key) {
    const lowerKey = typeof key === 'string' ? key.toLowerCase() : '';
    const keyIsSecret = lowerKey ? API_KEY_KEYS.has(lowerKey) : false;
    const keyIsPath = lowerKey ? FILE_PATH_KEYS.has(lowerKey) : false;
    const keyIsHost = lowerKey ? HOSTNAME_KEYS.has(lowerKey) : false;
    const keyIsRawSession = lowerKey ? RAW_SESSION_ID_KEYS.has(lowerKey) : false;

    if (!keyIsSecret && matchesAny(str, SECRET_VALUE_PATTERNS)) {
      apiKeys += 1;
    }
    if (!keyIsPath && matchesAny(str, FILE_PATH_PATTERNS)) {
      filePaths += 1;
    }
    if (!keyIsHost && matchesAny(str, hostPatterns)) {
      hostnames += 1;
    }
    if (!keyIsRawSession && key !== 'deviceId' && UUID_RE.test(str)) {
      rawSessionIds += 1;
    }
  }

  function walk(node, parentKey = null) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      inspectStringValue(node, parentKey);
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, null);
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (value === undefined) continue;
      const lowerKey = key.toLowerCase();
      if (PROMPT_KEYS.has(lowerKey)) prompts += 1;
      if (API_KEY_KEYS.has(lowerKey)) apiKeys += 1;
      if (FILE_PATH_KEYS.has(lowerKey)) filePaths += 1;
      if (HOSTNAME_KEYS.has(lowerKey) || MDNS_HOST_RE.test(key)) hostnames += 1;
      if (RAW_SESSION_ID_KEYS.has(lowerKey)) rawSessionIds += 1;

      if (typeof value === 'string') {
        inspectStringValue(value, key);
      } else if (value && typeof value === 'object') {
        walk(value, key);
      }
    }
  }

  walk(root, null);

  return {
    passed:
      prompts === 0 &&
      apiKeys === 0 &&
      filePaths === 0 &&
      hostnames === 0 &&
      rawSessionIds === 0,
    prompts,
    apiKeys,
    filePaths,
    hostnames,
    rawSessionIds,
    checkedBytes,
  };
}

function sanitizeDestinationUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return withoutLocalDetails(raw.trim());
  }
}

function stripSecretsForLog(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    if (matchesAny(value, SECRET_VALUE_PATTERNS)) return '[redacted]';
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return null;
  if (depth >= 8 || seen.has(value)) return null;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => stripSecretsForLog(item, depth + 1, seen));
  }

  const out = {};
  for (const [key, entryVal] of Object.entries(value)) {
    if (entryVal === undefined) continue;
    if (LOG_STRIP_KEYS.has(key.toLowerCase())) continue;
    out[key] = stripSecretsForLog(entryVal, depth + 1, seen);
  }
  return out;
}

function boundLoggedPayload(rawPayload) {
  if (rawPayload === undefined || rawPayload === null) return null;
  const cleaned = stripSecretsForLog(rawPayload);
  const serialized = JSON.stringify(cleaned);
  if (serialized === undefined) return null;
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength <= MAX_RECENT_PAYLOAD_BYTES) return cleaned;

  if (isPlainObject(cleaned) && (Array.isArray(cleaned.dailyUsage) || Array.isArray(cleaned.quotaHourly))) {
    const daily = Array.isArray(cleaned.dailyUsage) ? cleaned.dailyUsage.slice(-25) : [];
    const quota = Array.isArray(cleaned.quotaHourly) ? cleaned.quotaHourly.slice(-25) : [];
    const candidate = { ...cleaned, dailyUsage: daily, quotaHourly: quota, _truncated: true };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_RECENT_PAYLOAD_BYTES) {
      return candidate;
    }
  }
  return { _truncated: true, bytes: byteLength };
}

/**
 * Records an outbound upload in the bounded in-memory ring buffer (max 20 entries).
 * Never stores auth headers, tokens, or secrets.
 */
export function recordOutboundUpload(entry = {}) {
  const safePayload = boundLoggedPayload(entry.payload);
  const computedBytes =
    safePayload !== null ? Buffer.byteLength(JSON.stringify(safePayload), 'utf8') : 0;
  const bytes =
    Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? entry.bytes : computedBytes;
  const at =
    typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at))
      ? new Date(Date.parse(entry.at)).toISOString()
      : new Date().toISOString();
  const status =
    typeof entry.status === 'number' || typeof entry.status === 'string' ? entry.status : null;
  const kind =
    typeof entry.kind === 'string' && entry.kind.trim()
      ? entry.kind.trim().slice(0, 64)
      : 'outbound';
  const summary =
    typeof entry.summary === 'string' && entry.summary.trim()
      ? withoutLocalDetails(entry.summary.trim()).slice(0, 240)
      : '';

  const normalized = {
    at,
    destination: sanitizeDestinationUrl(entry.destination),
    kind,
    bytes,
    status,
    summary,
    payload: safePayload,
  };

  recentUploadBuffer.unshift(normalized);
  if (recentUploadBuffer.length > MAX_RECENT_UPLOADS) {
    recentUploadBuffer.length = MAX_RECENT_UPLOADS;
  }
  return structuredClone(normalized);
}

/**
 * Returns a safe copy of the most recent outbound uploads (newest first, max 20).
 */
export function getRecentOutboundUploads() {
  return structuredClone(recentUploadBuffer);
}

export function clearRecentOutboundUploads() {
  recentUploadBuffer.length = 0;
}

/**
 * Transparently wraps a fetch implementation used by cloud-sync so live sync
 * uploads (/v1/sync/push and /v1/sync/leaderboard/publish) are recorded in the
 * outbound ring buffer without touching auth headers or /v1/auth/* bodies.
 */
export function wrapCloudSyncFetch(fetchImpl = fetch, { record = recordOutboundUpload } = {}) {
  return async function auditedCloudSyncFetch(url, init = {}) {
    const method = String(init?.method || 'GET').toUpperCase();
    let parsedUrl = null;
    try {
      parsedUrl = new URL(String(url));
    } catch {
      parsedUrl = null;
    }

    const pathname = parsedUrl?.pathname || '';
    const isSyncPush = method === 'POST' && pathname === '/v1/sync/push';
    const isLeaderboardPublish = method === 'POST' && pathname === '/v1/sync/leaderboard/publish';

    if (!isSyncPush && !isLeaderboardPublish) {
      return fetchImpl(url, init);
    }

    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const bytes = Buffer.byteLength(bodyText, 'utf8');
    let parsedBody = null;
    try {
      parsedBody = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      parsedBody = null;
    }

    const summary = isSyncPush
      ? `${Array.isArray(parsedBody?.dailyUsage) ? parsedBody.dailyUsage.length : 0} daily rows, ${Array.isArray(parsedBody?.quotaHourly) ? parsedBody.quotaHourly.length : 0} quota buckets`
      : `Published leaderboard (${Array.isArray(parsedBody?.periods) ? parsedBody.periods.join(', ') : 'periods'})`;

    let status = 0;
    try {
      const response = await fetchImpl(url, init);
      status = response.status;
      return response;
    } finally {
      record({
        at: new Date().toISOString(),
        destination: `${parsedUrl.origin}${pathname}`,
        kind: isSyncPush ? 'cloud_sync_push' : 'leaderboard_publish',
        bytes,
        status,
        summary,
        payload: parsedBody,
      });
    }
  };
}

function resolveStatePath(env = process.env, explicitPath = null) {
  if (typeof explicitPath === 'string' && explicitPath.trim()) return explicitPath.trim();
  if (typeof env?.USAGE_HUB_CLOUD_SYNC_FILE === 'string' && env.USAGE_HUB_CLOUD_SYNC_FILE.trim()) {
    return env.USAGE_HUB_CLOUD_SYNC_FILE.trim();
  }
  return join(env?.HOME || homedir(), '.usage-hub', 'cloud-sync.json');
}

function resolveSafeOrigin(candidate, env) {
  if (typeof candidate === 'string' && candidate.trim()) {
    try {
      return normalizeCloudSyncOrigin(candidate, { env });
    } catch {
      // Fall back to default origin when misconfigured.
    }
  }
  if (typeof env?.USAGE_HUB_CLOUD_SYNC_ORIGIN === 'string' && env.USAGE_HUB_CLOUD_SYNC_ORIGIN.trim()) {
    try {
      return normalizeCloudSyncOrigin(env.USAGE_HUB_CLOUD_SYNC_ORIGIN, { env });
    } catch {
      // Fall back to default origin.
    }
  }
  return DEFAULT_CLOUD_SYNC_ORIGIN;
}

async function readCloudSyncFileMeta(env, stateFile) {
  const filePath = resolveStatePath(env, stateFile);
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isPlainObject(raw)) return null;
    return {
      connected: Boolean(raw.enabled === true && raw.sessionToken && raw.accountId),
      origin: typeof raw.origin === 'string' ? raw.origin : null,
      handle: typeof raw.handle === 'string' && raw.handle.trim() ? raw.handle.trim() : null,
      accountId: typeof raw.accountId === 'string' && raw.accountId ? raw.accountId : null,
    };
  } catch {
    return null;
  }
}

async function readLocalQuotaHourlyOffline(env = process.env, nowMs = Date.now()) {
  const home = env?.HOME || homedir();
  const dbPath =
    typeof env?.USAGE_HUB_DB === 'string' && env.USAGE_HUB_DB.trim()
      ? env.USAGE_HUB_DB.trim()
      : join(home, '.usage-hub', 'usage.db');
  if (!existsSync(dbPath)) return [];

  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 500');
    const fromIso = new Date(Math.max(0, nowMs - THIRTY_ONE_DAYS_MS)).toISOString();
    const toIso = new Date(nowMs).toISOString();
    return db
      .prepare(
        `SELECT
          provider_id AS providerId,
          window_id AS windowId,
          used_percent AS usedPercent,
          captured_at AS capturedAt
        FROM usage_history
        WHERE captured_at BETWEEN ? AND ? AND window_id != 'balance'
        ORDER BY captured_at ASC`,
      )
      .all(fromIso, toIso);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

function buildPreviewBody(dailyUsage, quotaHourly, fullBytes) {
  if (
    dailyUsage.length <= MAX_PREVIEW_ROWS &&
    quotaHourly.length <= MAX_PREVIEW_ROWS &&
    fullBytes <= MAX_PREVIEW_BYTES
  ) {
    return {
      body: { dailyUsage, quotaHourly },
      truncated: false,
      truncationNote: null,
    };
  }

  let previewDaily = dailyUsage.slice(-MAX_PREVIEW_ROWS);
  let previewQuota = quotaHourly.slice(-MAX_PREVIEW_ROWS);

  while (
    Buffer.byteLength(JSON.stringify({ dailyUsage: previewDaily, quotaHourly: previewQuota }), 'utf8') >
      MAX_PREVIEW_BYTES &&
    (previewDaily.length > 0 || previewQuota.length > 0)
  ) {
    if (previewDaily.length >= previewQuota.length && previewDaily.length > 0) {
      previewDaily = previewDaily.slice(Math.ceil(previewDaily.length / 2));
    } else if (previewQuota.length > 0) {
      previewQuota = previewQuota.slice(Math.ceil(previewQuota.length / 2));
    }
  }

  return {
    body: { dailyUsage: previewDaily, quotaHourly: previewQuota },
    truncated: true,
    truncationNote:
      `Display preview truncated to latest ${previewDaily.length} of ${dailyUsage.length} dailyUsage rows ` +
      `and ${previewQuota.length} of ${quotaHourly.length} quotaHourly rows; full ${fullBytes}-byte payload was audited.`,
  };
}

/**
 * Builds the exact live Dry-run Preview by invoking the real cloud-sync sanitizers,
 * auditing every byte of the full outbound payload, and bundling recent live uploads.
 * Makes zero external network calls.
 */
export async function buildOutboundInspection({
  env = process.env,
  stateFile = null,
  readLocalLeagueRows = null,
  readLocalQuotaHourly = null,
  cloudSyncStatus = null,
  recentUploads = null,
  now = Date.now(),
  localHostname = hostname(),
} = {}) {
  const currentNow = typeof now === 'function' ? now() : now;
  const safeNow = Number.isFinite(currentNow) ? currentNow : Date.now();

  const fileMeta = await readCloudSyncFileMeta(env, stateFile);
  const resolvedStatus =
    typeof cloudSyncStatus === 'function' ? await cloudSyncStatus() : cloudSyncStatus;

  const connected = isPlainObject(resolvedStatus)
    ? Boolean(resolvedStatus.connected)
    : Boolean(fileMeta?.connected);
  const origin = resolveSafeOrigin(
    isPlainObject(resolvedStatus) ? resolvedStatus.origin : fileMeta?.origin,
    env,
  );
  const handle = isPlainObject(resolvedStatus)
    ? typeof resolvedStatus.handle === 'string' && resolvedStatus.handle.trim()
      ? resolvedStatus.handle.trim()
      : null
    : (fileMeta?.handle ?? null);
  const accountId = fileMeta?.accountId ?? null;

  const rawDaily =
    typeof readLocalLeagueRows === 'function'
      ? await readLocalLeagueRows()
      : await readLocalRetainedLeagueRows(env);
  const rawQuota =
    typeof readLocalQuotaHourly === 'function'
      ? await readLocalQuotaHourly()
      : await readLocalQuotaHourlyOffline(env, safeNow);

  const dailyUsage = sanitizeDailyUsageRows(rawDaily, accountId, safeNow);
  const quotaHourly = sanitizeQuotaHourlyRows(rawQuota, safeNow);

  const fullBody = { dailyUsage, quotaHourly };
  const fullBytes = Buffer.byteLength(JSON.stringify(fullBody), 'utf8');
  const audit = auditOutboundPayload(fullBody, { localHostname });
  const { body, truncated, truncationNote } = buildPreviewBody(dailyUsage, quotaHourly, fullBytes);

  const uploads = Array.isArray(recentUploads)
    ? recentUploads.slice(0, MAX_RECENT_UPLOADS).map((entry) => ({
        at:
          typeof entry?.at === 'string' && Number.isFinite(Date.parse(entry.at))
            ? new Date(Date.parse(entry.at)).toISOString()
            : new Date(safeNow).toISOString(),
        destination: sanitizeDestinationUrl(entry?.destination),
        kind: typeof entry?.kind === 'string' && entry.kind.trim() ? entry.kind.trim() : 'outbound',
        bytes: Number.isSafeInteger(entry?.bytes) && entry.bytes >= 0 ? entry.bytes : 0,
        status:
          typeof entry?.status === 'number' || typeof entry?.status === 'string'
            ? entry.status
            : null,
        summary:
          typeof entry?.summary === 'string' ? withoutLocalDetails(entry.summary.trim()) : '',
        payload: boundLoggedPayload(entry?.payload),
      }))
    : getRecentOutboundUploads();

  return {
    generatedAt: new Date(safeNow).toISOString(),
    cliCommand: CLI_INSPECT_COMMAND,
    cloudSync: {
      connected,
      origin,
      handle,
    },
    audit,
    dryRunPayload: {
      destination: `${origin}/v1/sync/push`,
      bytes: fullBytes,
      dailyUsageCount: dailyUsage.length,
      quotaHourlyCount: quotaHourly.length,
      truncated,
      ...(truncationNote ? { truncationNote } : {}),
      body,
    },
    recentUploads: uploads,
  };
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
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };
  }
  return { Vary: 'Origin' };
}

function baseHeaders(origin, allowedOrigins, extraHeaders = {}) {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...loopbackCorsHeaders(origin, allowedOrigins),
    ...extraHeaders,
  };
}

function sendJson(res, status, payload, origin = '', allowedOrigins = null, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, baseHeaders(origin, allowedOrigins, extraHeaders));
  res.end(JSON.stringify(payload));
}

/**
 * Strictly loopback-only read-only HTTP handler for `GET /api/outbound-inspector`.
 * Returns `true` when it handled `/api/outbound-inspector`, or `false` otherwise.
 */
export async function handleOutboundInspectorRequest(req, res, ctx = {}) {
  const rawUrl = req.url || '';
  if (
    rawUrl !== '/api/outbound-inspector' &&
    !rawUrl.startsWith('/api/outbound-inspector?')
  ) {
    return false;
  }

  const origin = req.headers?.origin || '';
  const allowedOrigins = ctx.allowedOrigins ?? null;

  const remoteAddress = req.socket?.remoteAddress;
  if (!LOCAL_PEERS.has(remoteAddress) || !isAllowedLoopbackHost(req.headers?.host)) {
    sendJson(res, 403, { error: 'host_not_allowed' }, '', allowedOrigins);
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

  if (url.pathname !== '/api/outbound-inspector') {
    return false;
  }

  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if ((origin && !isAllowedLoopbackOrigin(origin, allowedOrigins)) || secFetchSite === 'cross-site') {
    sendJson(res, 403, { error: 'origin_not_allowed' }, '', allowedOrigins);
    return true;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, baseHeaders(origin, allowedOrigins));
    res.end();
    return true;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method_not_allowed' }, origin, allowedOrigins, {
      Allow: 'GET, HEAD, OPTIONS',
    });
    return true;
  }

  try {
    const inspection = await buildOutboundInspection({
      env: ctx.env ?? process.env,
      stateFile: ctx.stateFile ?? null,
      readLocalLeagueRows: ctx.readLocalLeagueRows ?? null,
      readLocalQuotaHourly: ctx.readLocalQuotaHourly ?? null,
      cloudSyncStatus: ctx.getCloudSyncStatus ?? ctx.cloudSyncStatus ?? null,
      recentUploads:
        typeof ctx.getRecentUploads === 'function' ? ctx.getRecentUploads() : (ctx.recentUploads ?? null),
      now: ctx.now ?? Date.now(),
      localHostname: ctx.localHostname ?? hostname(),
    });

    if (req.method === 'HEAD') {
      res.writeHead(200, baseHeaders(origin, allowedOrigins));
      res.end();
      return true;
    }

    sendJson(res, 200, inspection, origin, allowedOrigins);
    return true;
  } catch (error) {
    const message = withoutLocalDetails(error?.message || 'Outbound inspection failed');
    sendJson(res, 500, { error: 'inspector_error', message }, origin, allowedOrigins);
    return true;
  }
}

function isValidInspectionPayload(data) {
  return Boolean(
    isPlainObject(data) &&
      isPlainObject(data.cloudSync) &&
      isPlainObject(data.audit) &&
      typeof data.audit.passed === 'boolean' &&
      isPlainObject(data.dryRunPayload) &&
      typeof data.dryRunPayload.destination === 'string' &&
      isPlainObject(data.dryRunPayload.body) &&
      Array.isArray(data.recentUploads),
  );
}

/**
 * Fetches live inspection data from the local collector when running, or falls
 * back seamlessly to standalone offline inspection with zero network calls.
 */
export async function runInspectOutbound({
  collectorPort = 4317,
  env = process.env,
  fetchImpl = fetch,
  buildInspection = buildOutboundInspection,
  timeoutMs = INSPECT_FETCH_TIMEOUT_MS,
} = {}) {
  const collectorUrl = `http://127.0.0.1:${collectorPort}/api/outbound-inspector`;
  try {
    const response = await fetchImpl(collectorUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) {
      const parsed = await response.json();
      if (isValidInspectionPayload(parsed)) {
        return {
          report: parsed,
          source: 'collector',
          collectorUrl,
        };
      }
    }
  } catch {
    // Collector not running or unreachable; fall back cleanly to offline inspection.
  }

  const report = await buildInspection({ env });
  return {
    report,
    source: 'offline',
    collectorUrl,
  };
}

function formatByteCount(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 bytes';
  if (bytes < 1024) return `${bytes} bytes`;
  const kb = (bytes / 1024).toFixed(1);
  return `${bytes} bytes (${kb} KB)`;
}

function checkMark(count) {
  return count === 0 ? '✓' : '✗';
}

/**
 * Formats an outbound inspection payload into a clear human-readable CLI report.
 */
export function formatOutboundInspection(report, { source = 'offline', collectorUrl = '' } = {}) {
  const audit = report?.audit ?? {};
  const cloud = report?.cloudSync ?? {};
  const dryRun = report?.dryRunPayload ?? {};
  const recent = Array.isArray(report?.recentUploads) ? report.recentUploads : [];

  const syncState = cloud.connected
    ? `Connected as @${cloud.handle || 'unknown'}`
    : 'OFF (local only — nothing is sent)';

  const sourceLine =
    source === 'collector'
      ? `Live collector (${collectorUrl || 'http://127.0.0.1:4317/api/outbound-inspector'})`
      : 'Standalone offline preview (collector not running — zero network calls)';

  const auditLine =
    `  ${checkMark(audit.prompts)} ${audit.prompts ?? 0} prompts  ` +
    `${checkMark(audit.apiKeys)} ${audit.apiKeys ?? 0} API keys  ` +
    `${checkMark(audit.filePaths)} ${audit.filePaths ?? 0} file paths  ` +
    `${checkMark(audit.hostnames)} ${audit.hostnames ?? 0} hostnames  ` +
    `${checkMark(audit.rawSessionIds)} ${audit.rawSessionIds ?? 0} raw session IDs`;

  const lines = [
    'AI Usage Dashboard — Outbound Data Inspector (Dry-Run & Audit)',
    '==============================================================',
    `Source:        ${sourceLine}`,
    `Cloud Sync:    ${syncState}`,
    `Destination:   ${dryRun.destination || `${DEFAULT_CLOUD_SYNC_ORIGIN}/v1/sync/push`}`,
    `Payload Size:  ${formatByteCount(dryRun.bytes ?? 0)} (${dryRun.dailyUsageCount ?? 0} daily rows, ${dryRun.quotaHourlyCount ?? 0} quota buckets)`,
    `Privacy Audit: ${audit.passed ? 'PASSED' : 'FAILED'} (${formatByteCount(audit.checkedBytes ?? 0)} scanned)`,
    auditLine,
  ];

  if (dryRun.truncated && dryRun.truncationNote) {
    lines.push(`Preview Note:  ${dryRun.truncationNote}`);
  }

  lines.push('');
  if (recent.length === 0) {
    lines.push('Recent Uploads: none (0 uploads recorded in this session)');
  } else {
    lines.push(`Recent Uploads (${recent.length}):`);
    for (const item of recent.slice(0, 10)) {
      const statusText = item.status === null || item.status === undefined ? '-' : `HTTP ${item.status}`;
      lines.push(
        `  - ${item.at} | ${statusText} | ${item.kind} | ${formatByteCount(item.bytes)} | ${item.destination}` +
          (item.summary ? ` (${item.summary})` : ''),
      );
    }
  }

  lines.push('');
  lines.push('Exact Outbound JSON Payload (Dry-Run Preview):');
  lines.push(JSON.stringify(dryRun.body ?? { dailyUsage: [], quotaHourly: [] }, null, 2));
  lines.push('');

  return lines.join('\n');
}
