// A local calendar month, unlike the UTC periods used on the public board.
// Reuse the dashboard parse cache. No League history, CLI, vendor request or import.
import { createHash } from 'node:crypto';
import { accountEnvironment, accountSettings, extraAccounts, splitAccountId } from '../accounts.mjs';
import { withLocalCodexProfiles } from '../codex-profiles.mjs';
import { paidByOpenCodeGo } from '../cli-log-parsers.mjs';
import { sourceConfiguration } from '../desktop-preferences.mjs';
import { OPENCODE_GO_TOKENS } from '../shared.mjs';
import { shiftCalendarDate, toLocalCalendarDate } from '../subscriptions.mjs';
import { dailySessionKey } from './combined.mjs';
import { allowsLogSource, logReaderEnabled } from './history.mjs';
import { boardSources as sources, sources as syncSources, day, merge, pieces, priceRow } from './stats.mjs';

const maxAge = 5 * 60_000;
const rolloverAge = maxAge + 15 * 60_000;
const localKinds = new Set(['session_logs', 'session_log', 'status_line', 'cli', 'cli_session',
  'api_key', 'oauth', 'oauth_usage', 'local_cache']);

function primaryCard(card) {
  const kind = card.sourceKind ?? card.source_kind;
  return typeof card.id === 'string' && !card.id.includes('--') &&
    !card.accountKey && !card.accountSlot && !card.accountPublish && (card.accountNumber == null || card.accountNumber === 1) &&
    !card.deviceId && !card.device_id && (!card.device || card.device === 'local') &&
    !card.hosted && !card.imported && !card.historyOnly && (kind == null || localKinds.has(kind));
}

// Re-evaluate the primary root when handing rows to sync. The ordinary
// revision includes per-tool profile settings, but not the default HOME.
function primaryScope(source, desktop, env, scannedSettings) {
  if (!desktop || !Object.hasOwn(syncSources, source) || !allowsLogSource(source, env)) return;
  const id = source === 'opencode' ? 'opencode-local' : source;
  const config = scannedSettings ?? sourceConfiguration(id, desktop, env);
  if (desktop.sources?.[id]?.separateAccounts || config.mode === 'off' || !logReaderEnabled(source, config.env)) return;
  return createHash('sha256').update(JSON.stringify([
    config.revision, config.env.HOME, config.env.USAGE_HUB_DATA_DIR,
  ])).digest('hex');
}

// The local billing calendar and UTC day can group the same turns
// differently. Both must preserve the same unknown counters and splits.
// `name` is the public name of a model that counts as 'other'.
export function addCounts(row, total, cache, output, write = 0, reasoning, name) {
  row.total += total;
  row.cache = cache == null || row.cache === null ? null : row.cache + cache;
  row.output = output == null || row.output === null ? null : row.output + output;
  row.write += write;
  if (output != null && Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= output) {
    row.reasoning = (row.reasoning ?? 0) + reasoning;
  }
  if (name) addCounts(partOf(row, name), total, cache, output, write, reasoning);
}

function partOf(row, name) {
  row.parts ??= [];
  let part = row.parts.find(({ model }) => model === name);
  if (!part) row.parts.push(part = { model: name, total: 0, cache: 0, output: 0, write: 0 });
  return part;
}

export function finishCounts(row) {
  if ((row.cache ?? 0) + (row.output ?? 0) + row.write > row.total) {
    row.cache = row.output = null;
    row.write = 0;
  }
  if (row.output === null) delete row.reasoning;
  row.parts?.forEach(finishCounts);
}

function groupAccounts(providers, desktop, env) {
  const groups = new Map();
  if (!desktop) return groups;
  const disabled = new Set((env.USAGE_HUB_DISABLE_PROVIDERS || '').toLowerCase().split(',').map(x => x.trim()));
  for (const card of providers) {
    // The OpenCode Go card's tokens are from OpenCode's records. Those can also
    // hold other use from earlier in the month, too old for a card of its own.
    const { base, key } = splitAccountId(card[OPENCODE_GO_TOKENS] ? 'opencode-local' : card.id);
    const source = base === 'opencode-local' ? 'opencode' : base;
    if (!Object.hasOwn(sources, source) || disabled.has(source) || disabled.has(base)) continue;
    const setting = sourceConfiguration(base, desktop, env);
    if (setting.mode === 'off') continue;
    let config = setting;
    if (key && key !== 'local') {
      const account = extraAccounts(base, desktop).find(a => a.key === key);
      if (!account) continue;
      config = sourceConfiguration(base, accountSettings(base, account, desktop), accountEnvironment(base, env, account));
      // An extra quota snapshot or API key alone cannot identify a log directory.
      const folder = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', kimi: 'KIMI_CODE_HOME', grok: 'GROK_HOME',
        mcode: 'MINIMAX_DATA_DIR' }[source];
      if (!folder || !config.env[folder]?.trim() || config.mode === 'off') continue;
    }
    if (!logReaderEnabled(source, config.env)) continue;
    const accounts = groups.get(source) ?? [];
    const counts = (card.tokenEstimates ?? []).filter(e => e.basis === 'session_logs').map(e => e.totalTokens);
    const scope = !key && primaryCard(card) ? primaryScope(source, desktop, env, config) : undefined;
    const stamp = [card.id, config.revision, scope, ...counts];
    // One set of records behind two cards is read once.
    const known = accounts.find(account => account.id === base && !key);
    if (known) {
      known.stamp.push(...stamp);
      known.scope ??= scope;
    } else accounts.push({ id: key ? card.id : base, env: config.env, stamp, scope });
    groups.set(source, accounts);
  }
  return groups;
}

// Cache daily digests, never raw session identifiers. An incomplete read can
// still contribute counts to an export, but cannot justify a payback multiple.
async function readSource({ id: providerId, source, accounts, only }, scan, now, since, today, utcSince, rollingFrom) {
  const reports = [];
  const utcMonthStart = day(now).slice(0, 7) + '-01';
  const monthPrefix = today.slice(0, 7);
  const seen = new Map();
  let primary;
  for (const account of accounts) {
    // Mirror merge() on the UTC day, not the local billing day. A copied
    // session in another profile contributes only the larger daily count.
    const counters = new Map();
    const onUsage = (session, ms, model, total, utcKey, cache, output, write, reasoning, name) => {
      if (ms < utcSince || ms > now || !Number.isSafeInteger(total) || total <= 0) return;
      const id = Math.floor(ms / 86400000) + '/' + model + '/' + session;
      let row = counters.get(id);
      if (!row) {
        const date = day(ms);
        row = { date, source, model, key: dailySessionKey(source, date, session, utcKey),
          total: 0, cache: 0, output: 0, write: 0 };
        counters.set(id, row);
      }
      addCounts(row, total, cache, output, write, reasoning, name);
    };
    try {
      reports.push(await scan(source, account.env, now, false, {
        since, utcSince, calendar: toLocalCalendarDate, dashboardMonth: true, onUsage, only,
      }));
      for (const [key, row] of counters) {
        finishCounts(row);
        if (row.total > (seen.get(key)?.total ?? 0)) seen.set(key, row);
      }
      // Capture the primary rows *before* another local profile can win a
      // mirrored session. Valid observed counters survive a partial report.
      if (account.scope) {
        primary = {
          scope: account.scope,
          rows: [...counters.values()].filter(row => row.date >= utcMonthStart),
        };
      }
    } catch {
      reports.push({ version: 1, rows: [], partial: true });
    }
  }
  const report = merge(reports, Date.parse(today));
  const points = new Map();
  let cost = 0, incomplete = report.partial;
  let rolling30dCost = 0, rolling30dIncomplete = report.partial;
  for (const row of report.rows.flatMap(pieces)) {
    const inMonth = row.date.startsWith(monthPrefix) && row.date <= today;
    const inRolling30d = row.date >= rollingFrom && row.date <= today;
    if (!inMonth && !inRolling30d) continue;
    const price = priceRow(row);
    if (inRolling30d) {
      if (!price) rolling30dIncomplete = true;
      rolling30dCost += price?.costUsd ?? 0;
    }
    if (!inMonth) continue;
    if (!price) incomplete = true;
    const id = row.date + '/' + row.model;
    const point = points.get(id) ?? { date: row.date, providerId, model: row.model,
      tokens: 0, cost: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    point.tokens += row.total;
    point.cost += price?.costUsd ?? 0;
    cost += price?.costUsd ?? 0;
    if (row.cache === null || row.output === null || point.input === null) {
      point.input = point.cacheRead = point.cacheWrite = point.output = null;
    } else {
      point.input += row.total - row.cache - row.write - row.output;
      point.cacheRead += row.cache;
      point.cacheWrite += row.write;
      point.output += row.output;
    }
    points.set(id, point);
  }
  return {
    points: [...points.values()],
    cost,
    incomplete,
    rolling30dCost,
    rolling30dIncomplete,
    utcRows: [...seen.values()],
    primary,
    partial: report.partial,
  };
}

// Two mutually exclusive OpenCode billing subsets can share a session.
// Reassemble it before either hashing for upload or comparing cloud rows.
function appendRows(target, rows, split) {
  for (const row of rows) {
    if (!split) { target.push(row); continue; }
    const key = row.key + row.model;
    const previous = split.get(key);
    if (previous) {
      addCounts(previous, row.total, row.cache, row.output, row.write, row.reasoning);
      for (const part of row.parts ?? []) {
        addCounts(partOf(previous, part.model), part.total, part.cache, part.output, part.write, part.reasoning);
      }
      finishCounts(previous);
    } else {
      const copy = structuredClone(row);
      split.set(key, copy);
      target.push(copy);
    }
  }
}

function overviewTotals(rows, date, partial, at) {
  let month = 0, today = 0;
  for (const row of rows) {
    if (row.date > date || !row.date.startsWith(date.slice(0, 7))) continue;
    month += row.total;
    if (row.date === date) today += row.total;
  }
  if (Number.isSafeInteger(today) && Number.isSafeInteger(month) &&
      month > 0 && today >= 0 && today <= month && month <= 1e13) return { date, today, month, partial, at };
}

// A periodic sync can straddle UTC month end. Keep only the last observed
// day for one interval, while the same primary card is still present.
function monthTail(previous, current) {
  const tail = new Map();
  if (!previous || current.at < previous.at) return tail;
  const changed = previous.date.slice(0, 7) !== current.date.slice(0, 7);
  for (const [source, part] of changed ? previous.primary : previous.tail) {
    if (current.at - part.at > rolloverAge || current.primary.get(source)?.scope !== part.scope) continue;
    tail.set(source, changed ? { ...part, rows: part.rows.filter(row => row.date === previous.date) } : part);
  }
  return tail;
}

// Polling the value tile and exporting simultaneously share a scan. A new day,
// changed settings or new token counts invalidate the corresponding source.
export function createMonthReader(scan) {
  let cache = new Map();
  let snapshot, reading, demandAt, generation = 0;
  // The overview is renewed only after the dashboard has checked the source
  // stamps. A circle poll never refreshes its timestamp or opens a log.
  function fresh(now) {
    demandAt = now;
    if (snapshot && snapshot.at <= now && now - snapshot.at <= 90_000 &&
        snapshot.date === day(now)) return snapshot;
  }
  readMonth.overview = (now = Date.now()) => fresh(now)?.local;
  readMonth.combinedOverview = async (combined, now = Date.now()) => {
    const current = fresh(now);
    if (!current) return;
    const report = await combined({ rows: current.rows, currentMonth: true });
    if (current !== snapshot) return;
    return report ? overviewTotals(report.rows, current.date, current.partial, current.at) : current.local;
  };
  function latestReading(now) {
    // Of two readers at once, the one that started first finds the other's reading.
    if (reading && Math.abs(now - reading.at) <= 90_000 && reading.date === day(now)) return reading;
  }
  // All linked computers for the value strip, which has just had this month
  // read. It opens no log and, unlike a circle poll, asks for no further reads.
  // A month that has only begun is zero, not a missing total. A tool switched
  // off here still counts where it is used: the total is the same on each.
  readMonth.allDevices = async (combined, now = Date.now()) => {
    const current = latestReading(now);
    if (!current) return;
    const rows = (await combined({ rows: current.rows, currentMonth: true, everySource: true }))?.rows ?? current.rows;
    const [today, month] = [0, 0].map(() => ({ totalTokens: 0, costUsd: 0, unpriced: false }));
    for (const row of rows.flatMap(pieces)) {
      if (row.date > current.date || !row.date.startsWith(current.date.slice(0, 7))) continue;
      const price = priceRow(row);
      for (const period of row.date === current.date ? [today, month] : [month]) {
        period.totalTokens += row.total;
        if (price) period.costUsd += price.costUsd;
        else period.unpriced = true;
      }
    }
    if (Number.isSafeInteger(month.totalTokens)) return { date: current.date, partial: current.partial, today, month };
  };
  // Extended multi-device summary for the Overview cost strip and unified
  // rolling-30-day payback. Uses the in-memory scan without opening extra logs.
  readMonth.allDevicesSummary = async (combined, now = Date.now()) => {
    const current = latestReading(now);
    if (!current) return;
    const utcMonthStart = current.date.slice(0, 7) + '-01';
    const utcWeekFrom = shiftCalendarDate(current.date, -6);
    const utcRollingFrom = shiftCalendarDate(current.date, -29);
    const sinceDate = utcRollingFrom < utcMonthStart ? utcRollingFrom : utcMonthStart;
    const rows = (await combined({ rows: current.rows, sinceDate, everySource: true }))?.rows ?? current.rows;
    const makeAcc = () => ({
      totalTokens: 0, costUsd: 0, grossCacheSavingsUsd: 0, netCacheSavingsUsd: 0,
      hasCacheSavings: false, cacheReported: false, cachedTokens: 0, cacheWriteTokens: 0,
      uncachedInputTokens: 0, unpriced: false,
    });
    const today = makeAcc();
    const weekly = makeAcc();
    const month = { totalTokens: 0, costUsd: 0, unpriced: false };
    const rolling30d = { totalTokens: 0, costUsd: 0, unpriced: false };
    const rolling30dUsageByProviderUsd = {};
    const rolling30dIncompleteSet = new Set();
    const activeSourceSet = new Set();
    const accumulatePeriod = (acc, row, price) => {
      acc.totalTokens += row.total;
      if (price) {
        acc.costUsd += price.costUsd;
        if (typeof price.grossCacheSavingsUsd === 'number' && Number.isFinite(price.grossCacheSavingsUsd)) {
          acc.grossCacheSavingsUsd += price.grossCacheSavingsUsd;
          acc.hasCacheSavings = true;
        }
        if (typeof price.netCacheSavingsUsd === 'number' && Number.isFinite(price.netCacheSavingsUsd)) {
          acc.netCacheSavingsUsd += price.netCacheSavingsUsd;
          acc.hasCacheSavings = true;
        }
        if (row.cache != null && row.output != null && row.write != null) {
          const uncached = row.total - row.cache - row.output - row.write;
          if (uncached >= 0) {
            acc.cacheReported = true;
            acc.cachedTokens += row.cache;
            acc.cacheWriteTokens += row.write;
            acc.uncachedInputTokens += uncached;
          }
        }
      } else {
        acc.unpriced = true;
      }
    };
    const finalizePeriod = (acc) => {
      const denom = acc.cachedTokens + acc.cacheWriteTokens + acc.uncachedInputTokens;
      const cacheHitRate = acc.cacheReported && denom > 0
        ? Math.min(1, Math.max(0, acc.cachedTokens / denom))
        : null;
      return {
        totalTokens: acc.totalTokens,
        costUsd: acc.costUsd,
        grossCacheSavingsUsd: acc.hasCacheSavings ? acc.grossCacheSavingsUsd : 0,
        netCacheSavingsUsd: acc.hasCacheSavings ? acc.netCacheSavingsUsd : 0,
        cacheHitRate,
        unpriced: acc.unpriced,
      };
    };
    for (const row of rows.flatMap(pieces)) {
      if (row.date > current.date || row.date < sinceDate) continue;
      const inToday = row.date === current.date;
      const inWeek = row.date >= utcWeekFrom;
      const inMonth = row.date.startsWith(current.date.slice(0, 7));
      const inRolling30d = row.date >= utcRollingFrom;
      if (!inToday && !inWeek && !inMonth && !inRolling30d) continue;
      const price = priceRow(row);
      if (inToday) accumulatePeriod(today, row, price);
      if (inWeek) accumulatePeriod(weekly, row, price);
      if (inMonth) {
        month.totalTokens += row.total;
        if (price) month.costUsd += price.costUsd;
        else month.unpriced = true;
      }
      if (inRolling30d) {
        rolling30d.totalTokens += row.total;
        if (row.total > 0 && typeof row.source === 'string' && row.source) {
          activeSourceSet.add(row.source);
        }
        if (price) {
          rolling30d.costUsd += price.costUsd;
          if (typeof row.source === 'string' && row.source) {
            rolling30dUsageByProviderUsd[row.source] =
              (rolling30dUsageByProviderUsd[row.source] ?? 0) + price.costUsd;
          }
        } else {
          rolling30d.unpriced = true;
          if (typeof row.source === 'string' && row.source) rolling30dIncompleteSet.add(row.source);
        }
      }
    }
    if (current.localOpencodeGoRolling30d > 0) {
      rolling30dUsageByProviderUsd['opencode-go'] = current.localOpencodeGoRolling30d;
      if (rolling30dUsageByProviderUsd.opencode > 0) {
        const remaining = rolling30dUsageByProviderUsd.opencode - current.localOpencodeGoRolling30d;
        if (remaining > 1e-9) rolling30dUsageByProviderUsd.opencode = remaining;
        else delete rolling30dUsageByProviderUsd.opencode;
      }
      activeSourceSet.add('opencode-go');
    }
    if (!Number.isSafeInteger(rolling30d.totalTokens) || !Number.isSafeInteger(month.totalTokens)) return;
    return {
      date: current.date,
      partial: current.partial,
      today: finalizePeriod(today),
      weekly: finalizePeriod(weekly),
      month,
      rolling30d: {
        ...rolling30d,
        windowFrom: utcRollingFrom,
        windowTo: current.date,
        usageByProviderUsd: rolling30dUsageByProviderUsd,
        incompleteProviders: [...rolling30dIncompleteSet].sort(),
      },
      activeSources: [...activeSourceSet].sort(),
    };
  };
  // Only in-memory, locally observed primary counters. Never fetch a log,
  // touch retained history, or return a pulled/imported display projection.
  readMonth.syncRows = (desktop, env, now = Date.now()) => {
    if (!desktop || !env || !snapshot || snapshot.at > now || now - snapshot.at > rolloverAge) return [];
    const date = day(now);
    const result = [];
    for (const [source, part] of snapshot.primary) {
      if (part.scope !== primaryScope(source, desktop, env)) continue;
      const tail = snapshot.tail.get(source);
      if (tail && now - tail.at <= rolloverAge) {
        for (const row of tail.rows) result.push({ ...row });
      }
      if (snapshot.date === date && now - part.at < maxAge) {
        for (const row of part.rows) result.push({ ...row });
      } else if (snapshot.date.slice(0, 7) !== date.slice(0, 7) && now - part.at <= rolloverAge) {
        // The first sync may run before the first dashboard read of a month.
        for (const row of part.rows) if (row.date === snapshot.date) result.push({ ...row });
      }
    }
    return result;
  };
  readMonth.requested = (now = Date.now()) => demandAt <= now && now - demandAt < 120_000;
  readMonth.clearOverview = () => {
    generation++;
    cache = new Map();
    snapshot = reading = demandAt = undefined;
  };
  return readMonth;

  async function readMonth(providers, desktop, env, now) {
    const entries = cache;
    const attempt = ++generation;
    const utc = { date: day(now), rows: [], partial: false, at: now, primary: new Map(), localOpencodeGoRolling30d: 0 };
    const split = new Map(), primarySplit = new Map();
    const today = toLocalCalendarDate(now);
    const rollingFrom = shiftCalendarDate(today, -29);
    const date = new Date(now);
    const monthStart = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
    const rollingSince = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 29).getTime();
    const since = Math.min(monthStart, rollingSince);
    const utcRollingFrom = shiftCalendarDate(utc.date, -29);
    const utcMonthStart = utc.date.slice(0, 7) + '-01';
    const utcSince = Date.parse(utcRollingFrom < utcMonthStart ? utcRollingFrom : utcMonthStart);
    if (desktop && providers.some(card => card.id?.startsWith('codex--'))) {
      desktop = await withLocalCodexProfiles(desktop, env);
    }
    const groups = groupAccounts(providers, desktop, env);
    // What OpenCode's Go plan paid for counts towards that plan's price.
    const goApart = providers.some(card => card[OPENCODE_GO_TOKENS] && card.id === 'opencode-go');
    const values = [...groups].flatMap(([source, accounts]) => source === 'opencode' && goApart ? [
      { id: 'opencode-go', source, accounts, only: paidByOpenCodeGo },
      { id: source, source, accounts, only: reply => !paidByOpenCodeGo(reply) },
    ] : [{ id: source, source, accounts, only: null }]);
    for (const id of entries.keys()) if (!values.some(value => value.id === id)) entries.delete(id);
    const usageByProviderUsd = {}, incompleteProviders = [], historyPoints = [];
    const rolling30dUsageByProviderUsd = {}, rolling30dIncompleteProviders = [];
    for (const value of values) {
      const { id, accounts, only } = value;
      const stamp = JSON.stringify([today, utc.date, since, utcSince, Boolean(only), ...accounts.map(a => a.stamp)]);
      let entry = entries.get(id);
      if (entry?.stamp !== stamp || now < entry.at || now - entry.at >= maxAge) {
        const result = readSource(value, scan, now, since, today, utcSince, rollingFrom);
        entry = { stamp, at: now, result };
        entries.set(id, entry);
      }
      const report = await entry.result;
      appendRows(utc.rows, report.utcRows, only && split);
      if (report.primary) {
        const part = utc.primary.get(value.source) ?? { scope: report.primary.scope, at: entry.at, rows: [] };
        part.at = Math.min(part.at, entry.at);
        appendRows(part.rows, report.primary.rows, only && primarySplit);
        utc.primary.set(value.source, part);
      }
      utc.partial ||= report.partial;
      if (report.incomplete) incompleteProviders.push(id);
      if (report.rolling30dIncomplete) rolling30dIncompleteProviders.push(id);
      // Include positive priced spend as a conservative lower bound even when a
      // scan had skipped lines or unpriced legacy rows, while still flagging
      // the provider in incompleteProviders. Failed/zero-cost scans stay excluded.
      if (report.cost > 0) usageByProviderUsd[id] = report.cost;
      if (report.rolling30dCost > 0) rolling30dUsageByProviderUsd[id] = report.rolling30dCost;
      if (id === 'opencode-go' && report.rolling30dCost > 0) {
        utc.localOpencodeGoRolling30d = report.rolling30dCost;
      }
      for (const point of report.points) historyPoints.push(point);
    }
    if (attempt === generation) {
      utc.local = overviewTotals(utc.rows, utc.date, utc.partial, utc.at);
      utc.tail = monthTail(snapshot, utc);
      reading = desktop ? utc : undefined;
      snapshot = desktop && (utc.local || !utc.rows.length) ? utc : undefined;
    // Somebody else is still reading. This one has its figures all the same.
    } else if (desktop && entries === cache && !(reading?.at >= now)) {
      reading = utc;
    }
    return {
      usageByProviderUsd,
      incompleteProviders,
      rolling30dUsageByProviderUsd,
      rolling30dIncompleteProviders,
      rolling30dWindowFrom: rollingFrom,
      rolling30dWindowTo: today,
      historyPoints,
    };
  }
}
