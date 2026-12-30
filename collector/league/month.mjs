// A local calendar month, unlike the UTC periods used on the public board.
// Reuse the dashboard parse cache. No League history, CLI, vendor request or import.
import { accountEnvironment, accountSettings, extraAccounts, splitAccountId } from '../accounts.mjs';
import { withLocalCodexProfiles } from '../codex-profiles.mjs';
import { paidByOpenCodeGo } from '../cli-log-parsers.mjs';
import { sourceConfiguration } from '../desktop-preferences.mjs';
import { OPENCODE_GO_TOKENS } from '../shared.mjs';
import { toLocalCalendarDate } from '../subscriptions.mjs';
import { boardSources as sources, merge, priceRow } from './stats.mjs';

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
    const flag = 'USAGE_HUB_' + source.replaceAll('-', '_').toUpperCase() + '_LOG_ESTIMATE';
    if (/^(0|off|no|false)$/i.test(config.env[flag]?.trim())) continue;
    const accounts = groups.get(source) ?? [];
    const counts = (card.tokenEstimates ?? []).filter(e => e.basis === 'session_logs').map(e => e.totalTokens);
    const stamp = [card.id, config.revision, ...counts];
    // One set of records behind two cards is read once.
    const known = accounts.find(account => account.id === base && !key);
    if (known) known.stamp.push(...stamp);
    else accounts.push({ id: key ? card.id : base, env: config.env, stamp });
    groups.set(source, accounts);
  }
  return groups;
}

// Discard per-session identifiers before caching. An incomplete read can still
// contribute token counts to an export, but cannot justify a payback multiple.
async function readSource({ id: providerId, source, accounts, only }, scan, now, since, today) {
  const reports = [];
  for (const account of accounts) {
    try {
      reports.push(await scan(source, account.env, now, false, { since, calendar: toLocalCalendarDate, dashboardMonth: true, only }));
    } catch {
      reports.push({ version: 1, rows: [], partial: true });
    }
  }
  const report = merge(reports, Date.parse(today));
  const points = new Map();
  let cost = 0, incomplete = report.partial;
  for (const row of report.rows) {
    const price = priceRow(row);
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
  return { points: [...points.values()], cost, incomplete };
}

// Polling the value tile and exporting simultaneously share a scan. A new day,
// changed settings or new token counts invalidate the corresponding source.
export function createMonthReader(scan) {
  const cache = new Map();
  return async function readMonth(providers, desktop, env, now) {
    const today = toLocalCalendarDate(now);
    const date = new Date(now);
    const since = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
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
    for (const id of cache.keys()) if (!values.some(value => value.id === id)) cache.delete(id);
    const usageByProviderUsd = {}, incompleteProviders = [], historyPoints = [];
    for (const value of values) {
      const { id, accounts, only } = value;
      const stamp = JSON.stringify([today, since, Boolean(only), ...accounts.map(a => a.stamp)]);
      let entry = cache.get(id);
      if (entry?.stamp !== stamp || now < entry.at || now - entry.at >= 5 * 60_000) {
        const result = readSource(value, scan, now, since, today);
        entry = { stamp, at: now, result };
        cache.set(id, entry);
      }
      const report = await entry.result;
      if (report.incomplete) incompleteProviders.push(id);
      // Include positive priced spend as a conservative lower bound even when a
      // scan had skipped lines or unpriced legacy rows, while still flagging
      // the provider in incompleteProviders. Failed/zero-cost scans stay excluded.
      if (report.cost > 0) usageByProviderUsd[id] = report.cost;
      for (const point of report.points) historyPoints.push(point);
    }
    return { usageByProviderUsd, incompleteProviders, historyPoints };
  };
}
