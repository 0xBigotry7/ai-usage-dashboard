import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildExportFromCollector } from '../collector/exporter.mjs';
import { valueNote } from '../collector/league/card.mjs';
import { createMonthReader } from '../collector/league/month.mjs';
import { scan } from '../collector/league/route.mjs';
import { priceRow, rates, summarize } from '../collector/league/stats.mjs';
import { computeCacheSavings, computeTokenCost, resolveModelPricing, summarizeProvidersCost } from '../collector/pricing.mjs';
import { computePaybackSummary } from '../collector/subscriptions.mjs';

const today = new Date(2024, 1, 29, 12).getTime();
const plan = provider => ({
  id: provider, provider, kind: 'subscription', currency: 'USD',
  periods: [{ startDate: '2024-02-01', endDate: null, amountMinor: 10000, interval: 'month', intervalCount: 1 }],
});

test('calendar month uses local midnight and all observed days, independent of rolling quota windows', async t => {
  const home = await mkdtemp(join(tmpdir(), 'burnrings-month-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, '.claude', 'projects', 'synthetic');
  await mkdir(folder, { recursive: true });
  const start = new Date(2024, 1, 1).getTime();
  const turns = [start - 1, start, today - 10 * 86400000, today, today + 1].map((timestamp, i) =>
    JSON.stringify({
      type: 'assistant', timestamp: new Date(timestamp).toISOString(), sessionId: 'local-session', requestId: 'req' + i,
      message: { id: 'msg' + i, model: 'claude-sonnet-4-6', usage: { input_tokens: 10000000, output_tokens: 0 } },
    }));
  await writeFile(join(folder, 'log.jsonl'), turns.join('\n') + '\n');
  const month = await createMonthReader(scan)([{ id: 'claude' }], {}, {
    HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
  }, today);
  assert.deepEqual(month.usageByProviderUsd, { claude: 90 });
  assert.deepEqual(month.incompleteProviders, []);
  assert.deepEqual(month.historyPoints.map(p => p.date).sort(), ['2024-02-01', '2024-02-19', '2024-02-29']);
  const { payload } = buildExportFromCollector({
    now: today, historyPoints: month.historyPoints,
    costSummary: { providers: [{ id: 'claude', weekly: { totalTokens: 10000000, costUsd: 30 } }] },
  });
  assert.equal(payload.snapshot.month.tokens, 30000000);
  assert.equal(payload.snapshot.month.cost, 90);
  assert.equal(payload.daily.length, 3);
  assert.doesNotMatch(JSON.stringify(payload), /local-session|req\d|synthetic/);
  const noMonth = buildExportFromCollector({
    now: today, costSummary: { providers: [{ id: 'claude', weekly: { totalTokens: 10000000, costUsd: 30 } }] },
  });
  assert.equal(noMonth.payload.snapshot.month.tokens, 0);
});

test('payback uses dated rows from the requested month, including multiple accounts, and excludes unpaired fees', () => {
  const { totals } = computePaybackSummary({
    now: today, subscriptions: { version: 1, entries: [plan('claude'), plan('codex')] },
    dailyUsageByProviderUsd: {
      claude: { '2024-01-31': 99, '2024-02-19': 30 },
      'claude--work': { '2024-02-29': 30, '2024-03-01': 99 },
    },
    usageByProviderUsd: { claude: 999 },
  });
  assert.equal(totals.pairedPaidUsd, 100);
  assert.equal(totals.pairedUsageCostUsd, 60);
  assert.equal(totals.valueMultiple, 0.6);
  assert.deepEqual(totals.excludedProviders, ['codex']);
  const summary = computePaybackSummary({
    now: today, monthlyUsageByProviderUsd: { claude: { '2024-01': 30, '2024-02': 60 } },
  });
  assert.equal(summary.byProvider.claude.usageCostUsd, 60);
});

test('month reads respect source switches, deduplicate mirrored counters and avoid re-reading unchanged logs', async () => {
  const calls = [];
  const readMonth = createMonthReader(async source => {
    calls.push(source);
    return { version: 1, rows: [{ source, date: '2024-02-19', key: 'f'.repeat(32), model: 'claude-sonnet-4-6',
      total: 10000000, output: 0, write: 0, cache: 0 }], partial: false };
  });
  const desktop = { sources: {
    claude: { accounts: [{ key: 'work', values: { CLAUDE_CONFIG_DIR: '/synthetic/example' } }] },
    codex: { mode: 'off' },
  } };
  const cards = ['claude', 'claude--work', 'claude--none', 'codex', 'kimi', 'opencode-local'].map(id => ({ id }));
  const env = { USAGE_HUB_KIMI_LOG_ESTIMATE: 'off', USAGE_HUB_DISABLE_PROVIDERS: 'opencode' };
  const [first, second] = await Promise.all([readMonth(cards, desktop, env, today), readMonth(cards, desktop, env, today)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.usageByProviderUsd, { claude: 30 });
  assert.deepEqual(calls, ['claude', 'claude']);
  assert.doesNotMatch(JSON.stringify(first), /work|synthetic|ffff/);
  cards[0].tokenEstimates = [{ basis: 'session_logs', totalTokens: 12 }];
  await readMonth(cards, desktop, env, today + 1000);
  assert.equal(calls.length, 4);
  desktop.sources.claude.mode = 'off';
  assert.deepEqual((await readMonth(cards, desktop, env, today + 2000)).usageByProviderUsd, {});
  assert.equal(calls.length, 4);
});

test('partial and mixed-unpriced scans contribute conservative lower-bound spend while flagging incompleteProviders; failed scans stay excluded', async () => {
  const readMonth = createMonthReader(async source => {
    if (source === 'kimi') throw Error('Synthetic unreadable file');
    return { version: 1, partial: source === 'claude', rows: [
      { source, date: '2024-02-29', key: '1'.repeat(32), total: 1000000, model: 'gpt-5.4', cache: 0, output: 0, write: 0 },
      { source, date: '2024-02-29', key: '2'.repeat(32), total: 1000000, model: 'other', cache: 0, output: 0, write: 0 },
    ] };
  });
  const result = await readMonth([{ id: 'kimi' }, { id: 'claude' }, { id: 'codex' }, { id: 'antigravity--local' }], {}, {}, today);
  assert.deepEqual(result.usageByProviderUsd, { claude: 2.5, codex: 2.5, antigravity: 2.5 });
  assert.deepEqual(result.incompleteProviders, ['kimi', 'claude', 'codex', 'antigravity']);
});

test('weekly cost summary prefers trailing rolling_7d over shorter post-reset weekly_cycle and prices gemini-4 tiered models', () => {
  const summary = summarizeProvidersCost([
    {
      id: 'codex',
      name: 'OpenAI Codex',
      tokenEstimates: [
        { periodId: 'today', totalTokens: 20_000_000, inputTokens: 20_000_000, cachedInputTokens: 0, outputTokens: 0, models: [{ label: 'gpt-5.4', estimatedTokens: 20_000_000, inputTokens: 20_000_000, cachedInputTokens: 0, outputTokens: 0 }] },
        { periodId: 'weekly_cycle', totalTokens: 5_000_000, inputTokens: 5_000_000, cachedInputTokens: 0, outputTokens: 0, models: [{ label: 'gpt-5.4', estimatedTokens: 5_000_000, inputTokens: 5_000_000, cachedInputTokens: 0, outputTokens: 0 }] },
        { periodId: 'rolling_7d', totalTokens: 40_000_000, inputTokens: 40_000_000, cachedInputTokens: 0, outputTokens: 0, models: [{ label: 'gpt-5.4', estimatedTokens: 40_000_000, inputTokens: 40_000_000, cachedInputTokens: 0, outputTokens: 0 }] },
      ],
    },
  ]);
  assert.equal(summary.totals.today.costUsd, 50);
  assert.equal(summary.totals.weekly.costUsd, 100);
  assert.ok(summary.totals.weekly.costUsd >= summary.totals.today.costUsd);

  const tiered = priceRow({ model: 'gemini-4-hydrogen-tiered-high', total: 1_000_000, cache: 0, output: 0, write: 0 });
  assert.ok(tiered && tiered.costUsd > 0);
});

test('BurnBoard uses the collector list prices, including cache reads and write premiums', () => {
  for (const model of ['kimi-k3.1-pro', 'gemini-2.5-pro', 'glm-4.7', 'gpt-5.4', 'claude-opus-4-6']) {
    const usage = { model, input: 100000, cacheRead: 100000, cacheWrite: model.startsWith('claude') ? 40000 : 0, output: 10000 };
    const price = priceRow({ model, total: 210000 + usage.cacheWrite, cache: usage.cacheRead, output: usage.output, write: usage.cacheWrite });
    assert.equal(price.costUsd, computeTokenCost(usage, { applyLongContextTiers: false }).costUsd);
    assert.equal(price.netCacheSavingsUsd, computeCacheSavings(usage).netCacheSavingsUsd);
  }
});

test('the Mac app has the same list prices as BurnBoard, for every name BurnBoard can price', async () => {
  const page = await readFile(new URL('../apps/macos-menu-bar/Sources/UsageMenuBar/LeaguePage.swift', import.meta.url), 'utf8');
  const table = (name, line) => {
    const [, body] = page.match(new RegExp(`static let ${name}: \\[String: \\w+\\] = \\[\\n([\\s\\S]*?)\\n {4}\\]`));
    const lines = body.split('\n').map(text => text.match(line));
    assert(lines.every(Boolean), name + ' has a line this test cannot read');
    return new Map(lines.map(([, key, ...value]) => [key, value]));
  };
  const aliases = table('aliases', /^ {8}"([^"]+)": "([^"]+)",$/);
  const prices = table('rates', /^ {8}"([^"]+)": Rate\(input: ([\d.]+), output: ([\d.]+), cacheRead: ([\d.]+), cacheWrite: ([\d.]+)\),$/);
  for (const name of new Set([...rates.keys(), ...aliases.keys(), ...prices.keys()])) {
    const { input, output, cacheRead, cacheWrite } = resolveModelPricing(name).pricing;
    assert.deepEqual(prices.get(aliases.get(name)?.[0] ?? name)?.map(Number), [input, output, cacheRead, cacheWrite], name);
  }
});

test('value posters follow the selected range and omit subscription details and incomplete estimates', () => {
  const row = { source: 'kimi', date: '2024-02-29', model: 'kimi-k3.1-pro', total: 14500000, output: 500000, cache: 10000000, write: 0 };
  const rows = [row, { ...row, date: '2024-02-28', model: 'other' }];
  const report = summarize({ rows }, { start: row.date, end: row.date });
  const t = en => en;
  const note = valueNote({ ...report, fee: 777, valueMultiple: 0.12345 }, t);
  assert.equal(note, 'API ≈ USD 15.00 · Net cache savings USD 18.00');
  assert.equal(valueNote({ ...report, partial: true }, t), null);
  assert.equal(valueNote(summarize({ rows }, '2024-02'), t), null);
  assert.equal(valueNote(summarize({ rows: [{ ...row, cache: null }] }, row.date), t), null);
  assert.match(valueNote({ ...report, netCacheSavingsUsd: -2 }, t), /Net cache cost USD 2.00/);
});

test('exported model buckets never reveal private model aliases in any period', () => {
  const label = 'customer-private-deployment';
  const { payload } = buildExportFromCollector({
    now: today,
    costSummary: { providers: [{ id: 'codex--work', today: {
      totalTokens: 5000, costUsd: 0, models: [{ model: label, totalTokens: 5000 }],
    } }] },
    historyPoints: [{ date: '2024-02-29', providerId: 'codex--work', tokens: 5000, model: label }],
  });
  assert.equal(payload.snapshot.today.perModel.other.tokens, 5000);
  assert.equal(payload.snapshot.month.perModel.other.tokens, 5000);
  assert.doesNotMatch(JSON.stringify(payload), /customer-private|--work/);
});

test('rolling 30-day payback spans month and year boundaries without dropping to zero on day 1 while keeping calendar-month exports intact', async t => {
  const jan1 = new Date(2027, 0, 1, 12).getTime();
  const home = await mkdtemp(join(tmpdir(), 'burnrings-rolling30d-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, '.claude', 'projects', 'synthetic');
  await mkdir(folder, { recursive: true });
  const dec2 = new Date(2026, 11, 2, 12).getTime();   // 30 days before Jan 1 -> outside 30-day inclusive window [Dec 3..Jan 1]
  const dec3 = new Date(2026, 11, 3, 12).getTime();   // first day inside rolling 30d
  const dec20 = new Date(2026, 11, 20, 12).getTime(); // mid-December
  const turns = [dec2, dec3, dec20, jan1].map((timestamp, i) =>
    JSON.stringify({
      type: 'assistant', timestamp: new Date(timestamp).toISOString(), sessionId: 'rolling-session', requestId: 'req' + i,
      message: { id: 'msg' + i, model: 'claude-sonnet-4-6', usage: { input_tokens: 10_000_000, output_tokens: 0 } },
    }));
  await writeFile(join(folder, 'log.jsonl'), turns.join('\n') + '\n');

  const result = await createMonthReader(scan)([{ id: 'claude' }], {}, {
    HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
  }, jan1);
  // Calendar month (2027-01) keeps only Jan 1 ($30) so monthly exports stay exact.
  assert.deepEqual(result.usageByProviderUsd, { claude: 30 });
  assert.deepEqual(result.historyPoints.map(p => p.date), ['2027-01-01']);
  // Rolling 30d (2026-12-03..2027-01-01) includes Dec 3 + Dec 20 + Jan 1 ($90), excluding Dec 2.
  assert.equal(result.rolling30dWindowFrom, '2026-12-03');
  assert.equal(result.rolling30dWindowTo, '2027-01-01');
  assert.deepEqual(result.rolling30dUsageByProviderUsd, { claude: 90 });

  const payback = computePaybackSummary({
    now: jan1,
    scope: 'rolling_30d',
    subscriptions: { version: 1, entries: [{
      id: 'claude', provider: 'claude', kind: 'subscription', currency: 'USD',
      periods: [{ startDate: '2026-12-01', endDate: null, amountMinor: 10000, interval: 'month', intervalCount: 1 }],
    }] },
    usageByProviderUsd: result.rolling30dUsageByProviderUsd,
  });
  assert.equal(payback.scope, 'rolling_30d');
  assert.equal(payback.windowFrom, '2026-12-03');
  assert.equal(payback.windowTo, '2027-01-01');
  assert.equal(payback.totals.pairedUsageCostUsd, 90);
  assert.equal(payback.totals.pairedPaidUsd, 100);
  assert.equal(payback.totals.valueMultiple, 0.9);
});
