import { day, priceRow } from './league/stats.mjs';

const DAY_MS = 86_400_000;

// Managed sync reports UTC dates, not timestamps. Seven days includes today
// and the previous six dates. Never present this as a provider reset cycle.
export function cloudUsageRange(now) {
  const today = day(now);
  const week = day(now - 6 * DAY_MS);
  const rolling30d = day(now - 29 * DAY_MS);
  const month = today.slice(0, 7) + '-01';
  return { today, week, rolling30d, month, from: rolling30d < month ? rolling30d : month };
}

function counters() {
  return { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
    outputTokens: 0, reasoningOutputTokens: 0, complete: true };
}

function add(counter, row, complete) {
  counter.totalTokens += row.totalTokens;
  counter.complete &&= complete;
  // The card schema includes cached reads and writes within input, and
  // reasoning within output. Sync transmits the input components separately.
  counter.inputTokens += row.inputTokens + row.cachedTokens + row.cacheWriteTokens;
  counter.cachedInputTokens += row.cachedTokens;
  counter.cacheWriteTokens += row.cacheWriteTokens;
  counter.outputTokens += row.outputTokens;
  counter.reasoningOutputTokens += row.reasoningTokens;
}

function breakdown(counter) {
  if (!counter.complete) return {};
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningOutputTokens } = counter;
  return { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningOutputTokens };
}

function summarize(rows, start, periodId) {
  const all = counters();
  const models = new Map();
  let cost, partial = false;
  for (const row of rows) {
    if (row.utcDate < start) continue;
    // Some devices know only the total. A missing split must never become
    // uncached input or generate a zero-cost estimate.
    const complete = row.inputTokens + row.cachedTokens + row.cacheWriteTokens + row.outputTokens === row.totalTokens;
    const price = complete && priceRow({
      model: row.model, total: row.totalTokens, cache: row.cachedTokens,
      write: row.cacheWriteTokens, output: row.outputTokens,
    });
    if (Number.isFinite(price?.costUsd)) cost = (cost ?? 0) + price.costUsd;
    else partial = true;
    if (!periodId) continue;
    if (!models.has(row.model)) models.set(row.model, counters());
    add(models.get(row.model), row, complete);
    add(all, row, complete);
  }
  const estimate = all.totalTokens ? {
    basis: 'synced_logs', scope: 'synced_device', periodId, periodStartAt: start + 'T00:00:00.000Z',
    totalTokens: all.totalTokens, ...breakdown(all),
    models: [...models].map(([model, counts]) => ({
      id: model, label: model, estimatedTokens: counts.totalTokens, ...breakdown(counts), countedInTotal: true,
    })).sort((a, b) => b.estimatedTokens - a.estimatedTokens),
  } : undefined;
  return { estimate, cost, partial };
}

// Only copies selected by the server's global session deduplication are
// attributable. Device-less legacy rows remain useful in the combined report,
// but cannot be assigned to a particular card. Never expose device/session IDs.
// Devices that share one entry of `cards` use one plan, and their tokens add up.
export function attachCloudUsage(cards, rows, range, lastSyncAt) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const id = row.source === 'opencode' ? 'opencode-local' : row.source;
    const card = cards.get(id + '|' + row.deviceId);
    if (!card) continue;
    if (!groups.has(card)) groups.set(card, []);
    groups.get(card).push(row);
  }
  const syncTime = Date.parse(lastSyncAt);
  for (const [card, records] of groups) {
    const today = summarize(records, range.today, 'today');
    const week = summarize(records, range.week, 'rolling_7d');
    const month = summarize(records, range.month);
    const rolling30d = range.rolling30d ? summarize(records, range.rolling30d) : month;
    const estimates = [today.estimate, week.estimate].filter(Boolean);
    if (estimates.length) {
      card.tokenEstimates = estimates;
      card.tokenUsage = estimates[0];
    }
    card.syncedCost = {
      todayUsd: today.cost, weeklyUsd: week.cost, monthlyUsageUsd: month.cost,
      rolling30dUsageUsd: rolling30d.cost,
      partial: week.partial, monthlyPartial: month.partial,
      rolling30dPartial: rolling30d.partial,
      latestUsageDate: records.at(-1).utcDate,
      ...(Number.isFinite(syncTime) ? { asOf: new Date(syncTime).toISOString() } : {}),
    };
  }
}
