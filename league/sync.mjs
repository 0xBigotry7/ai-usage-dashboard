import { readChanges, dayRollups, deviceCoverage, periodScores } from './sync-partitions.mjs';
import { day, firstSyncSources, isPart, laterNames, modelBucket, partMark, sources } from '../collector/league/stats.mjs';
import { readJsonBody, validEntry, validRange } from './circles.mjs';
import { blockedWords, refuses } from './names.mjs';
import { authenticateSession, sanitizeDeviceLabel, sessionHeaders } from './accounts.mjs';

export const MAX_SYNC_BODY_BYTES = 512 * 1024;
export const MAX_DAILY_BATCH = 500;
export const MAX_QUOTA_BATCH = 500;
export const MAX_TOKENS = 1_000_000_000_000;
const EARLIEST_DATE = '2020-01-01';
const EARLIEST_HOUR_BUCKET = Math.floor(Date.UTC(2020, 0, 1) / 3_600_000);
const MAX_LEADERBOARD_PERIODS = 12;
const MAX_LEADERBOARD_ROOMS = 10;
const ROOM_WINDOWS_LIMIT = 120;
// An app reads answers up to 32 MB, which is some 100,000 rows. No total hangs on
// a name, so in a larger account the names of the oldest days stay out.
const MAX_ROWS_WITH_NAMES = 80_000;
const D1_BATCH_CHUNK = 80;

const ALLOWED_PUSH_KEYS = new Set(['dailyUsage', 'quotaHourly', 'deviceLabel']);
const ALLOWED_DAILY_KEYS = new Set([
  'utcDate',
  'source',
  'model',
  'sessionHash',
  'totalTokens',
  'inputTokens',
  'cachedTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens',
]);
const ALLOWED_QUOTA_KEYS = new Set([
  'providerId',
  'windowId',
  'hourBucket',
  'usedPercent',
  'remainingValue',
  'unit',
  'resetsAt',
]);
const ALLOWED_PUBLISH_KEYS = new Set(['periods', 'rooms', 'includeDaily', 'includeBreakdown']);

const SESSION_HASH_RE = /^[a-f0-9]{16,64}$/;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const WINDOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const UNIT_RE = /^[A-Za-z0-9$€£¥%/_-]{1,16}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ROOM_ID_RE = /^(open|[a-f0-9]{32})$/;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasOnlyKeys(obj, allowed) {
  if (!isPlainObject(obj)) return false;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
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

export function validateDailyRow(row, now) {
  if (!hasOnlyKeys(row, ALLOWED_DAILY_KEYS)) return null;
  const maxDate = day(now);
  const {
    utcDate,
    source,
    model,
    sessionHash,
    totalTokens,
    inputTokens = 0,
    cachedTokens = 0,
    cacheWriteTokens = 0,
    outputTokens = 0,
    reasoningTokens = 0,
  } = row;

  if (!validUtcDate(utcDate, maxDate)) return null;
  if (typeof source !== 'string' || !Object.hasOwn(sources, source)) return null;
  if (typeof model !== 'string' || model.length === 0 || model.length >= 60 ||
      (modelBucket(model) !== model && !isPart(model))) return null;
  if (typeof sessionHash !== 'string' || !SESSION_HASH_RE.test(sessionHash)) return null;
  if (!validTokenInt(totalTokens, 1)) return null;
  if (
    !validTokenInt(inputTokens, 0) ||
    !validTokenInt(cachedTokens, 0) ||
    !validTokenInt(cacheWriteTokens, 0) ||
    !validTokenInt(outputTokens, 0) ||
    !validTokenInt(reasoningTokens, 0)
  ) {
    return null;
  }
  if (inputTokens + cachedTokens + cacheWriteTokens + outputTokens > totalTokens) return null;
  if (reasoningTokens > outputTokens) return null;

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

export function validateQuotaRow(row, now) {
  if (!hasOnlyKeys(row, ALLOWED_QUOTA_KEYS)) return null;
  const maxHourBucket = Math.floor((now + 86_400_000) / 3_600_000);
  const {
    providerId,
    windowId,
    hourBucket,
    usedPercent = null,
    remainingValue = null,
    unit = null,
    resetsAt = null,
  } = row;

  if (typeof providerId !== 'string' || !PROVIDER_ID_RE.test(providerId) || providerId.includes('--')) return null;
  if (typeof windowId !== 'string' || !WINDOW_ID_RE.test(windowId)) return null;
  if (!Number.isSafeInteger(hourBucket) || hourBucket < EARLIEST_HOUR_BUCKET || hourBucket > maxHourBucket) return null;

  let cleanPercent = null;
  if (usedPercent !== null && usedPercent !== undefined) {
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) {
      return null;
    }
    cleanPercent = usedPercent === 0 ? 0 : Math.round(usedPercent * 1000) / 1000;
  }

  let cleanRemaining = null;
  if (remainingValue !== null && remainingValue !== undefined) {
    if (typeof remainingValue !== 'number' || !Number.isFinite(remainingValue) || remainingValue < 0 || remainingValue > MAX_TOKENS) {
      return null;
    }
    cleanRemaining = remainingValue === 0 ? 0 : Math.round(remainingValue * 1_000_000) / 1_000_000;
  }

  if (cleanPercent === null && cleanRemaining === null) return null;

  let cleanUnit = null;
  if (unit !== null && unit !== undefined) {
    if (typeof unit !== 'string' || !UNIT_RE.test(unit)) return null;
    cleanUnit = unit;
  }

  let cleanResetsAt = null;
  if (resetsAt !== null && resetsAt !== undefined) {
    if (typeof resetsAt !== 'string' || !ISO_UTC_RE.test(resetsAt) || !Number.isFinite(Date.parse(resetsAt))) {
      return null;
    }
    cleanResetsAt = resetsAt;
  }

  return {
    providerId,
    windowId,
    hourBucket,
    usedPercent: cleanPercent,
    remainingValue: cleanRemaining,
    unit: cleanUnit,
    resetsAt: cleanResetsAt,
  };
}

async function runBatched(db, statements) {
  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK) {
    await db.batch(statements.slice(i, i + D1_BATCH_CHUNK));
  }
}

// `linkedFirst`: today's apps leave out the rows of a device that is gone. A
// session that a linked one has too must therefore come as that one's row.
// Rows that name a part of a row "other" come only on request (`named`): that row
// counts them already, and an app up to 1.5.1 would stop its sync over them.
async function queryDeduplicatedRows(db, accountId, filterClause = '', filterArgs = [], linkedFirst = false, named = false) {
  const sql = `
    WITH ranked AS (
      SELECT
        utc_date, source, model, session_hash,
        total_tokens, input_tokens, cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
        device_id, updated_at,
        ROW_NUMBER() OVER (
          PARTITION BY utc_date, source, model, session_hash
          ORDER BY
            ${linkedFirst ? 'device_id IN (SELECT id FROM sync_devices WHERE account_id = ?) DESC,' : ''}
            total_tokens DESC,
            (input_tokens + cached_tokens + cache_write_tokens + output_tokens) DESC,
            reasoning_tokens DESC,
            updated_at DESC
        ) AS rn
      FROM sync_daily_usage ${filterClause ? 'INDEXED BY sync_daily_usage_account_date' : ''}
      WHERE account_id = ?${filterClause}${named ? '' : " AND model NOT LIKE 'other:%'"}
    )
    SELECT
      utc_date, source, model, session_hash,
      total_tokens, input_tokens, cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
      device_id, updated_at
    FROM ranked
    WHERE rn = 1
    ORDER BY utc_date ASC, source ASC, model ASC, session_hash ASC
  `;
  return (await db.prepare(sql).bind(...(linkedFirst ? [accountId] : []), accountId, ...filterArgs).all()).results;
}

function summarizeMerged(rows) {
  const byDaySourceModel = new Map();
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

    const bucketKey = `${row.utcDate}|${row.source}|${row.model}`;
    const existing = byDaySourceModel.get(bucketKey) ?? {
      utcDate: row.utcDate,
      source: row.source,
      model: row.model,
      totalTokens: 0,
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      sessionCount: 0,
    };
    existing.totalTokens += row.totalTokens;
    existing.inputTokens += row.inputTokens;
    existing.cachedTokens += row.cachedTokens;
    existing.cacheWriteTokens += row.cacheWriteTokens;
    existing.outputTokens += row.outputTokens;
    existing.reasoningTokens += row.reasoningTokens;
    existing.sessionCount += 1;
    byDaySourceModel.set(bucketKey, existing);
  }

  return {
    dailySummary: [...byDaySourceModel.values()],
    totals: {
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
    },
  };
}

function buildLeaderboardEntry(rows, period, { includeDaily = false, includeBreakdown = true } = {}) {
  let totalTokens = 0;
  const activeDates = new Set();
  const sourceTotals = new Map();
  const modelTotals = new Map();
  const dayTotals = new Map();

  for (const row of rows) {
    totalTokens += row.total_tokens;
    activeDates.add(row.utc_date);
    sourceTotals.set(row.source, (sourceTotals.get(row.source) ?? 0) + row.total_tokens);
    modelTotals.set(row.model, (modelTotals.get(row.model) ?? 0) + row.total_tokens);
    dayTotals.set(row.utc_date, (dayTotals.get(row.utc_date) ?? 0) + row.total_tokens);
  }

  const thousands = Math.floor(totalTokens / 1000);
  if (!Number.isSafeInteger(thousands) || thousands < 1 || thousands > 1e10) {
    return { totalTokens, thousands: 0, activeDays: activeDates.size, entry: null };
  }

  const agents = {};
  const models = {};
  if (includeBreakdown) {
    for (const [src, tokens] of sourceTotals.entries()) {
      const k = Math.floor(tokens / 1000);
      if (k > 0) agents[src] = k;
    }
    const sortedModels = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
    for (const [model, tokens] of sortedModels) {
      const k = Math.floor(tokens / 1000);
      if (k > 0) models[model] = k;
    }
  }

  const entry = { period, thousands, agents, models };
  if (includeDaily) {
    const history = {};
    const recentDays = [...dayTotals.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .slice(0, 31)
      .reverse();
    for (const [dateKey, tokens] of recentDays) {
      const k = Math.floor(tokens / 1000);
      if (k > 0) history[dateKey] = k;
    }
    if (Object.keys(history).length > 0) entry.history = history;
  }

  return { totalTokens, thousands, activeDays: activeDates.size, entry };
}

export async function handleSyncRequest({ req, url, db, now, reply, authenticate = authenticateSession }) {
  const path = url.pathname.slice('/v1/sync/'.length);

  if (path === 'push') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const session = await authenticate(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);

    const parsed = await readJsonBody(req, MAX_SYNC_BODY_BYTES);
    if (!parsed.ok || !hasOnlyKeys(parsed.value, ALLOWED_PUSH_KEYS)) {
      return reply({ error: 'Invalid sync payload' }, 400);
    }

    const { dailyUsage = [], quotaHourly = [], deviceLabel } = parsed.value;
    if (!Array.isArray(dailyUsage) || !Array.isArray(quotaHourly)) {
      return reply({ error: 'dailyUsage and quotaHourly must be arrays' }, 400);
    }
    if (dailyUsage.length > MAX_DAILY_BATCH || quotaHourly.length > MAX_QUOTA_BATCH) {
      return reply({ error: 'Sync batch exceeds maximum size' }, 400);
    }

    let cleanDeviceLabel = null;
    if (deviceLabel !== undefined) {
      cleanDeviceLabel = sanitizeDeviceLabel(deviceLabel);
      if (!cleanDeviceLabel) return reply({ error: 'Invalid device label' }, 400);
    }

    const validatedDaily = [];
    for (const row of dailyUsage) {
      const clean = validateDailyRow(row, now);
      if (!clean) return reply({ error: 'Invalid daily usage row' }, 400);
      validatedDaily.push(clean);
    }

    const validatedQuota = [];
    for (const row of quotaHourly) {
      const clean = validateQuotaRow(row, now);
      if (!clean) return reply({ error: 'Invalid quota hourly row' }, 400);
      validatedQuota.push(clean);
    }

    const statements = [];
    if (cleanDeviceLabel && cleanDeviceLabel !== session.device.label) {
      statements.push(
        db
          .prepare('UPDATE sync_devices SET label = ?, last_seen_at = ? WHERE id = ? AND account_id = ?')
          .bind(cleanDeviceLabel, now, session.device.id, session.account.id),
      );
    }

    const dailyStmt = db.prepare(`
      INSERT INTO sync_daily_usage(
        account_id, device_id, utc_date, source, model, session_hash,
        total_tokens, input_tokens, cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, device_id, utc_date, source, model, session_hash) DO UPDATE SET
        total_tokens = MAX(sync_daily_usage.total_tokens, excluded.total_tokens),
        input_tokens = CASE
          WHEN excluded.total_tokens > sync_daily_usage.total_tokens THEN excluded.input_tokens
          WHEN excluded.total_tokens = sync_daily_usage.total_tokens
            AND (excluded.input_tokens + excluded.cached_tokens + excluded.cache_write_tokens + excluded.output_tokens)
              > (sync_daily_usage.input_tokens + sync_daily_usage.cached_tokens + sync_daily_usage.cache_write_tokens + sync_daily_usage.output_tokens)
            THEN excluded.input_tokens
          ELSE sync_daily_usage.input_tokens
        END,
        cached_tokens = CASE
          WHEN excluded.total_tokens > sync_daily_usage.total_tokens THEN excluded.cached_tokens
          WHEN excluded.total_tokens = sync_daily_usage.total_tokens
            AND (excluded.input_tokens + excluded.cached_tokens + excluded.cache_write_tokens + excluded.output_tokens)
              > (sync_daily_usage.input_tokens + sync_daily_usage.cached_tokens + sync_daily_usage.cache_write_tokens + sync_daily_usage.output_tokens)
            THEN excluded.cached_tokens
          ELSE sync_daily_usage.cached_tokens
        END,
        cache_write_tokens = CASE
          WHEN excluded.total_tokens > sync_daily_usage.total_tokens THEN excluded.cache_write_tokens
          WHEN excluded.total_tokens = sync_daily_usage.total_tokens
            AND (excluded.input_tokens + excluded.cached_tokens + excluded.cache_write_tokens + excluded.output_tokens)
              > (sync_daily_usage.input_tokens + sync_daily_usage.cached_tokens + sync_daily_usage.cache_write_tokens + sync_daily_usage.output_tokens)
            THEN excluded.cache_write_tokens
          ELSE sync_daily_usage.cache_write_tokens
        END,
        output_tokens = CASE
          WHEN excluded.total_tokens > sync_daily_usage.total_tokens THEN excluded.output_tokens
          WHEN excluded.total_tokens = sync_daily_usage.total_tokens
            AND (excluded.input_tokens + excluded.cached_tokens + excluded.cache_write_tokens + excluded.output_tokens)
              > (sync_daily_usage.input_tokens + sync_daily_usage.cached_tokens + sync_daily_usage.cache_write_tokens + sync_daily_usage.output_tokens)
            THEN excluded.output_tokens
          ELSE sync_daily_usage.output_tokens
        END,
        reasoning_tokens = CASE
          WHEN excluded.total_tokens > sync_daily_usage.total_tokens THEN excluded.reasoning_tokens
          WHEN excluded.total_tokens = sync_daily_usage.total_tokens
            AND (excluded.input_tokens + excluded.cached_tokens + excluded.cache_write_tokens + excluded.output_tokens)
              > (sync_daily_usage.input_tokens + sync_daily_usage.cached_tokens + sync_daily_usage.cache_write_tokens + sync_daily_usage.output_tokens)
            THEN excluded.reasoning_tokens
          WHEN excluded.total_tokens = sync_daily_usage.total_tokens
            AND excluded.output_tokens = sync_daily_usage.output_tokens
            THEN MAX(sync_daily_usage.reasoning_tokens, excluded.reasoning_tokens)
          ELSE sync_daily_usage.reasoning_tokens
        END,
        updated_at = MAX(sync_daily_usage.updated_at, excluded.updated_at)
      WHERE excluded.total_tokens > sync_daily_usage.total_tokens
        OR (excluded.total_tokens = sync_daily_usage.total_tokens AND (
          (excluded.input_tokens + excluded.cached_tokens + excluded.cache_write_tokens + excluded.output_tokens)
            > (sync_daily_usage.input_tokens + sync_daily_usage.cached_tokens + sync_daily_usage.cache_write_tokens + sync_daily_usage.output_tokens)
          OR (excluded.output_tokens = sync_daily_usage.output_tokens AND excluded.reasoning_tokens > sync_daily_usage.reasoning_tokens)
        ))
    `);

    for (const row of validatedDaily) {
      statements.push(
        dailyStmt.bind(
          session.account.id,
          session.device.id,
          row.utcDate,
          row.source,
          row.model,
          row.sessionHash,
          row.totalTokens,
          row.inputTokens,
          row.cachedTokens,
          row.cacheWriteTokens,
          row.outputTokens,
          row.reasoningTokens,
          now,
        ),
      );
    }

    const quotaStmt = db.prepare(`
      INSERT INTO sync_quota_hourly(
        account_id, device_id, provider_id, window_id, hour_bucket,
        used_percent, remaining_value, unit, resets_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, device_id, provider_id, window_id, hour_bucket) DO UPDATE SET
        used_percent = excluded.used_percent,
        remaining_value = excluded.remaining_value,
        unit = excluded.unit,
        resets_at = excluded.resets_at,
        updated_at = excluded.updated_at
      WHERE excluded.updated_at >= sync_quota_hourly.updated_at AND (
        excluded.used_percent IS NOT sync_quota_hourly.used_percent
        OR excluded.remaining_value IS NOT sync_quota_hourly.remaining_value
        OR excluded.unit IS NOT sync_quota_hourly.unit
        OR excluded.resets_at IS NOT sync_quota_hourly.resets_at
      )
    `);

    for (const row of validatedQuota) {
      statements.push(
        quotaStmt.bind(
          session.account.id,
          session.device.id,
          row.providerId,
          row.windowId,
          row.hourBucket,
          row.usedPercent,
          row.remainingValue,
          row.unit,
          row.resetsAt,
          now,
        ),
      );
    }

    if (statements.length > 0) await runBatched(db, statements);

    return reply({
      ok: true,
      acceptedDaily: validatedDaily.length,
      acceptedQuota: validatedQuota.length,
      deviceId: session.device.id,
      serverTime: now,
    }, 200, sessionHeaders(session));
  }

  // Pushes only ever raise a stored count, so a wrong upload needs a way down.
  // A device clears its own totals and uploads what it has again. It cannot
  // name another device, and keeps its session and its hourly readings. Signing
  // in again made it a new device: its sessions go from the signed-out one too.
  if (path === 'usage') {
    if (req.method !== 'DELETE') return reply({ error: 'Method not allowed' }, 405, { Allow: 'DELETE' });
    const session = await authenticate(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    await db.batch([
      db.prepare(`DELETE FROM sync_daily_usage AS gone WHERE account_id = ?
        AND device_id NOT IN (SELECT id FROM sync_devices WHERE account_id = ?)
        AND EXISTS (SELECT 1 FROM sync_daily_usage WHERE account_id = gone.account_id AND device_id = ?
          AND utc_date = gone.utc_date AND source = gone.source AND model = gone.model AND session_hash = gone.session_hash)`)
        .bind(session.account.id, session.account.id, session.device.id),
      db.prepare('DELETE FROM sync_daily_usage WHERE account_id = ? AND device_id = ?').bind(session.account.id, session.device.id),
    ]);
    return reply({ ok: true, clearedDeviceId: session.device.id, serverTime: now }, 200, sessionHeaders(session));
  }

  if (path === 'pull') {
    if (req.method !== 'GET') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    const session = await authenticate(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);

    const sinceParam = url.searchParams.get('since');
    let filterClause = '';
    const filterArgs = [];
    if (sinceParam !== null && sinceParam !== '') {
      if (!validUtcDate(sinceParam, day(now))) {
        return reply({ error: 'Invalid since date' }, 400);
      }
      filterClause = ' AND utc_date >= ?';
      filterArgs.push(sinceParam);
    }

    const includeQuota = ['1', 'true'].includes((url.searchParams.get('includeQuota') || '').toLowerCase());
    const quotaSinceRaw = url.searchParams.get('quotaSinceHour');
    let quotaSinceHour = null;
    if (quotaSinceRaw !== null && quotaSinceRaw !== '') {
      if (!/^\d{1,8}$/.test(quotaSinceRaw)) return reply({ error: 'Invalid quotaSinceHour' }, 400);
      quotaSinceHour = Number(quotaSinceRaw);
    }

    // Only upgraded collectors request this protocol. Older clients and
    // explicitly date-filtered pulls keep the original full-response contract.
    const changes = url.searchParams.get('changes') === '1' && !sinceParam
      ? await readChanges(db, session.account.id, url.searchParams, includeQuota) : null;
    if (changes?.days?.length) {
      filterClause = ` AND utc_date IN (${changes.days.map(() => '?').join(',')})`;
      filterArgs.push(...changes.days);
    }
    const withNames = url.searchParams.get('names') === '1';
    const rawRows = changes?.days?.length === 0 ? [] : await queryDeduplicatedRows(
      db, session.account.id, filterClause, filterArgs, Boolean(changes), withNames);
    const known = new Set([...firstSyncSources, ...(url.searchParams.get('sources') || '').split(',')]);
    const rows = rawRows.filter((row) => known.has(row.source)).map((row) => ({
      utcDate: row.utc_date,
      source: row.source,
      model: row.model,
      sessionHash: row.session_hash,
      totalTokens: row.total_tokens,
      inputTokens: row.input_tokens,
      cachedTokens: row.cached_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      deviceId: row.device_id,
      updatedAt: row.updated_at,
    }));
    const isNamed = ({ model }) => model.startsWith(partMark);
    const mergedRows = rows.filter((row) => !isNamed(row));
    const namedRows = rows.filter(isNamed);
    const names = withNames ? {
      names: [...laterNames], namedRows: namedRows.slice(Math.max(0, rows.length - MAX_ROWS_WITH_NAMES)),
    } : {};

    const summary = changes ? { changes } : summarizeMerged(mergedRows);

    const deviceRows = changes ? await deviceCoverage(db, session.account.id, changes.days?.length === 0) : (
      await db
        .prepare(
          `SELECT
             d.id, d.label, d.platform, d.created_at, d.last_seen_at,
             COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
             COUNT(DISTINCT u.utc_date) AS active_days,
             MIN(u.utc_date) AS first_date,
             MAX(u.utc_date) AS last_date
           FROM sync_devices d
           LEFT JOIN sync_daily_usage u
             ON u.account_id = d.account_id AND u.device_id = d.id AND u.model NOT LIKE 'other:%'${filterClause ? ' AND u.utc_date >= ?' : ''}
           WHERE d.account_id = ?
           GROUP BY d.id
           ORDER BY d.created_at ASC`,
        )
        .bind(...(filterArgs.length ? [filterArgs[0], session.account.id] : [session.account.id]))
        .all()
    ).results;

    const devices = deviceRows.map((row) => ({
      id: row.id,
      label: row.label,
      platform: row.platform,
      createdAt: row.created_at,
      lastSeenAt: row.id === session.device.id ? session.device.lastSeenAt : row.last_seen_at,
      current: row.id === session.device.id,
      ...(changes?.days?.length === 0 ? {} : {
        totalTokens: row.total_tokens,
        activeDays: row.active_days,
        firstDate: row.first_date ?? null,
        lastDate: row.last_date ?? null,
      }),
    }));

    let quotaHourly = [];
    if (includeQuota && changes?.hours?.length !== 0) {
      // Existing clients expect one row per hour across all devices. Newer
      // clients can show individual machine snapshots without combining plans.
      const partition = url.searchParams.get('quotaByDevice') === '1' ? 'device_id, ' : '';
      let qClause = quotaSinceHour !== null ? ' AND hour_bucket >= ?' : '';
      const qArgs = quotaSinceHour !== null ? [session.account.id, quotaSinceHour] : [session.account.id];
      if (changes?.hours?.length) {
        qClause += ` AND hour_bucket IN (${changes.hours.map(() => '?').join(',')})`;
        qArgs.push(...changes.hours);
      }
      const rawQuota = (
        await db
          .prepare(
            `WITH ranked_q AS (
               SELECT
                 provider_id, window_id, hour_bucket, used_percent, remaining_value, unit, resets_at, device_id, updated_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY ${partition}provider_id, window_id, hour_bucket
                   ORDER BY updated_at DESC, device_id ASC
                 ) AS rn
               FROM sync_quota_hourly INDEXED BY sync_quota_hourly_account_bucket
               WHERE account_id = ?${qClause}
             )
             SELECT provider_id, window_id, hour_bucket, used_percent, remaining_value, unit, resets_at, device_id, updated_at
             FROM ranked_q
             WHERE rn = 1
             ORDER BY hour_bucket ASC, provider_id ASC, window_id ASC`,
          )
          .bind(...qArgs)
          .all()
      ).results;

      quotaHourly = rawQuota.map((row) => ({
        providerId: row.provider_id,
        windowId: row.window_id,
        hourBucket: row.hour_bucket,
        usedPercent: row.used_percent,
        remainingValue: row.remaining_value,
        unit: row.unit,
        resetsAt: row.resets_at,
        deviceId: row.device_id,
        updatedAt: row.updated_at,
      }));
    }

    return reply({
      ok: true,
      account: {
        id: session.account.id,
        handle: session.account.handle,
        provider: session.account.provider,
        avatarUrl: session.account.avatarUrl,
        suggestedHandle: session.account.suggestedHandle ?? null,
        handleCustom: Boolean(session.account.handleCustom),
      },
      since: sinceParam || null,
      serverTime: now,
      sources: Object.keys(sources),
      mergedRows,
      ...names,
      ...summary,
      devices,
      ...(includeQuota ? { quotaHourly } : {}),
    }, 200, sessionHeaders(session));
  }

  if (path === 'leaderboard/publish') {
    if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const session = await authenticate(req, db, now);
    if (!session) return reply({ error: 'Unauthorized' }, 401);

    const parsed = await readJsonBody(req, 4096);
    if (!parsed.ok || !hasOnlyKeys(parsed.value, ALLOWED_PUBLISH_KEYS)) {
      return reply({ error: 'Invalid leaderboard publish payload' }, 400);
    }

    const { periods: rawPeriods, rooms: rawRooms = ['open'], includeDaily = false, includeBreakdown = true } = parsed.value;
    if (
      !Array.isArray(rawPeriods) ||
      rawPeriods.length === 0 ||
      rawPeriods.length > MAX_LEADERBOARD_PERIODS ||
      !Array.isArray(rawRooms) ||
      rawRooms.length === 0 ||
      rawRooms.length > MAX_LEADERBOARD_ROOMS ||
      typeof includeDaily !== 'boolean' ||
      typeof includeBreakdown !== 'boolean'
    ) {
      return reply({ error: 'Invalid periods, rooms, or options' }, 400);
    }

    const uniquePeriods = [...new Set(rawPeriods)];
    if (!uniquePeriods.every((period) => validRange(period, now))) {
      return reply({ error: 'Invalid UTC period' }, 400);
    }
    const uniqueRooms = [...new Set(rawRooms)];
    if (!uniqueRooms.every((room) => typeof room === 'string' && ROOM_ID_RE.test(room))) {
      return reply({ error: 'Invalid room identifier' }, 400);
    }

    const memberDigest = session.account.memberDigest;
    const enrolledRooms = [];
    const skippedRooms = [];

    for (const room of uniqueRooms) {
      const existingMember = await db
        .prepare('SELECT alias FROM league_members WHERE room = ? AND member = ?')
        .bind(room, memberDigest)
        .first();
      if (existingMember) {
        // Keep the public Open League alias aligned with the owner's current
        // account handle without altering private circle nicknames.
        if (room === 'open' && existingMember.alias !== session.account.handle) {
          const words = await blockedWords(db, now);
          if (refuses(session.account.handle, words)) {
            return reply({ error: 'Handle not allowed on Open League' }, 422);
          }
          const aliasTaken = await db
            .prepare("SELECT member FROM league_members WHERE room = 'open' AND alias = ? AND member <> ?")
            .bind(session.account.handle, memberDigest)
            .first();
          if (aliasTaken) {
            return reply({ error: 'Handle is already used by another Open League member' }, 409);
          }
          await db.prepare("UPDATE league_members SET alias = ? WHERE room = 'open' AND member = ?")
            .bind(session.account.handle, memberDigest).run();
        }
        enrolledRooms.push(room);
        continue;
      }
      if (room !== 'open') {
        skippedRooms.push({ room, reason: 'not_a_member' });
        continue;
      }
      const words = await blockedWords(db, now);
      if (refuses(session.account.handle, words)) {
        return reply({ error: 'Handle not allowed on Open League' }, 422);
      }
      const aliasTaken = await db
        .prepare("SELECT member FROM league_members WHERE room = 'open' AND alias = ?")
        .bind(session.account.handle)
        .first();
      if (aliasTaken && aliasTaken.member !== memberDigest) {
        return reply({ error: 'Handle is already used by another Open League member' }, 409);
      }
      await db
        .prepare("INSERT OR IGNORE INTO league_members(room, member, alias, joined) VALUES('open', ?, ?, ?)")
        .bind(memberDigest, session.account.handle, now)
        .run();
      enrolledRooms.push(room);
    }

    const published = [];
    for (const skipped of skippedRooms) {
      for (const period of uniquePeriods) {
        published.push({ room: skipped.room, period, published: false, reason: skipped.reason });
      }
    }

    const days = enrolledRooms.length ? await dayRollups(db, session.account.id) : [];
    const revision = days.reduce((max, d) => Math.max(max, d.revision), 0);
    // A second device can publish while this Worker is computing its scores.
    // Never overwrite a newer snapshot with one computed before that push.
    const revisionSql = "(SELECT COALESCE(MAX(revision), 0) FROM sync_partitions WHERE account_id = ? AND kind = 'day')";
    for (const period of uniquePeriods) {
      const rows = periodScores(days, period);
      const computed = buildLeaderboardEntry(rows, period, { includeDaily, includeBreakdown });

      if (!computed.entry || !validEntry(computed.entry, now)) {
        for (const room of enrolledRooms) {
          published.push({
            room,
            period,
            published: false,
            reason: computed.totalTokens < 1000 ? 'below_minimum' : 'invalid_entry',
            totalTokens: computed.totalTokens,
          });
        }
        continue;
      }

      const dimensionsJson = JSON.stringify({
        models: computed.entry.models,
        agents: computed.entry.agents,
        ...(computed.entry.history ? { history: computed.entry.history } : {}),
      });

      for (const room of enrolledRooms) {
        let kept = await db
          .prepare(
            `INSERT INTO league_results
             SELECT ?, ?, ?, ?, ?, ?
             WHERE (SELECT COUNT(*) FROM league_results WHERE room = ? AND member = ? AND period <> ?) < ${ROOM_WINDOWS_LIMIT}
               AND ${revisionSql} = ?
             ON CONFLICT(room, member, period) DO UPDATE SET
               thousands = excluded.thousands,
               dimensions = excluded.dimensions,
               updated = excluded.updated
             WHERE league_results.thousands <> excluded.thousands OR league_results.dimensions <> excluded.dimensions
                OR league_results.updated < excluded.updated - 86400000
             RETURNING 1 AS ok`,
          )
          .bind(
            room,
            memberDigest,
            period,
            computed.thousands,
            dimensionsJson,
            now,
            room,
            memberDigest,
            period,
            session.account.id,
            revision,
          )
          .first();
        if (!kept) {
          const check = await db.prepare(`SELECT ${revisionSql} AS revision,
            EXISTS(SELECT 1 FROM league_results WHERE room = ? AND member = ? AND period = ?) AS present`)
            .bind(session.account.id, room, memberDigest, period).first();
          if (check.revision !== revision) return reply({ error: 'Usage changed during publication. Retry sync.' }, 409);
          kept = check.present;
        }

        published.push({
          room,
          period,
          published: Boolean(kept),
          ...(kept ? {} : { reason: 'too_many_periods' }),
          thousands: computed.thousands,
          totalTokens: computed.totalTokens,
          activeDays: computed.activeDays,
        });
      }
    }

    return reply({
      ok: true,
      handle: session.account.handle,
      published,
    }, 200, sessionHeaders(session));
  }

  return reply({ error: 'Not found' }, 404);
}
