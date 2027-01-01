import {
  ARCHIVED_MODEL_PRICING, BASELINE_MODEL_PRICING, MODEL_ALIASES,
  standardCacheSavings, standardCostUsd, standardRates,
} from './pricing-core.mjs';

export const sources = {
  codex: 'Codex',
  claude: 'Claude Code',
  kimi: 'Kimi Code',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  'gemini-cli': 'Gemini CLI',
  'qwen-code': 'Qwen Code',
  'command-code': 'Command Code',
  grok: 'Grok Build',
};
// Every sync client knows these. One from before a later source was added
// refuses a whole pull over a row it cannot name, and a Worker from before it
// refuses a whole push. So later sources travel only once both ends name them.
export const firstSyncSources = Object.keys(sources).filter(id => id !== 'grok');
// Managed sync uses the list above, the headless agent its first part.
// Local log readers can evolve independently.
export const boardSources = { ...sources, zcode: 'ZCode', mcode: 'MiniMax Code' };
// Keep private aliases and custom route names out of exported counters: a name
// passes only in the form its vendor publishes.
const published = [
  /^gpt-\d+(?:\.\d+)?o?(?:-(?:codex|sol|astra|mini|nano|pro|max)){0,2}$/,
  /^o\d(?:-(?:mini|pro))?$/,
  /^claude-(?:sonnet|opus|haiku|fable)-\d+(?:-\d+)?$/,
  /^claude-\d+(?:-\d+)?-(?:sonnet|opus|haiku)$/,
  /^gemini-\d+(?:\.\d+)?-(?:flash|pro|neon|hydrogen)(?:-lite)?(?:-preview|-n|-r|-tiered-high)?$/,
  /^kimi-k\d+(?:\.\d+)?(?:-pro|-flash)?$/,
  /^glm-\d+(?:\.\d+)?(?:-(?:air|airx|flash|flashx|plus|pro|turbo|code|coding|thinking|x|z1)){0,2}$/,
  /^minimax-m\d+(?:\.\d+)?(?:-(?:pro|fast|flash|highspeed|lightning|preview|free))?$/,
  /^qwen\d*(?:\.\d+)?(?:-(?:coder|max|plus|turbo|flash|long|thinking|instruct|omni|vl|preview|\d+b|a\d+b)){1,3}$/,
  /^qwq-\d+b(?:-preview)?$/,
  /^doubao-(?:seed|pro|lite|1\.5)(?:-(?:code|pro|lite|thinking|vision|\d+(?:\.\d+)?|\d+k)){0,3}$/,
  /^grok-\d+(?:\.\d+)?(?:-(?:build|fast|mini))?$/,
  /^grok-code-fast-1$/,
  /^deepseek-(?:chat|reasoner|coder|v\d+(?:\.\d+)?|r\d+)(?:-(?:pro|lite|distill|exp|terminus|speciale))?$/,
];
export function modelBucket(id) {
  if (typeof id !== 'string') return 'other';
  const name = id.toLowerCase().replace(/^kimi-code\/k/, 'kimi-k');
  return published.some((form) => form.test(name)) ? name : 'other';
}
// Use the same model for a freshly scanned report and its local count cache.
export function reportModel(raw) {
  return modelBucket(String(raw ?? '').toLowerCase().replace(/-(?:20\d{6}|20\d\d-\d\d-\d\d)$/, ''));
}
// Only exact public names and declared aliases can get a price on a report.
// The catalog must never widen the set of names allowed onto the wire.
const catalog = { ...ARCHIVED_MODEL_PRICING, ...BASELINE_MODEL_PRICING };
const prices = new Map();
export const rates = new Map();
for (const name of new Set([...Object.keys(catalog), ...Object.keys(MODEL_ALIASES)])) {
  if (modelBucket(name) !== name) continue;
  const pricing = catalog[MODEL_ALIASES[name] ?? name];
  if (!pricing) continue;
  prices.set(name, { pricing, standard: standardRates(pricing) });
  rates.set(name, [pricing.input, pricing.cacheRead, pricing.output, pricing.cacheWrite]);
}

// A missing split (or a write for a model without a write rate) is not free.
export function priceRow(row) {
  const match = prices.get(row.model);
  if (!match || row.cache == null || row.output == null || row.write == null ||
      (row.write > 0 && !match.pricing.cacheWrite) ||
      (row.cache > 0 && match.pricing.cacheRead == null)) return null;
  const buckets = {
    input: row.total - row.cache - row.output - row.write,
    outputBillable: row.output,
    cacheRead: row.cache,
    cacheWrite: row.write,
    cacheWrite5m: row.write,
    cacheWrite1h: 0,
    cacheReported: true,
  };
  if (buckets.input < 0) return null;
  const savings = standardCacheSavings(buckets, match.pricing);
  return {
    costUsd: standardCostUsd(buckets, match.standard),
    grossCacheSavingsUsd: savings.grossCacheSavingsUsd,
    netCacheSavingsUsd: savings.netCacheSavingsUsd,
  };
}

// A nickname or circle name as it is kept, or null: letters and digits of any
// script with the marks that belong to them (Thai and Hindi vowels, an accent
// typed apart), and the punctuation names are written with. Letters that show
// nothing, such as the Hangul fillers, are refused, and a run of spaces is one
// space, so that no two names look alike for those reasons. One rule for the
// page and the service.
export function label(text) {
  if (typeof text !== 'string') return null;
  const name = text.normalize('NFC').replace(/[ \u3000]+/g, ' ').trim();
  return /^[\p{L}\p{N}]\p{M}*(?:[\p{L}\p{N}]\p{M}*|[ _.'’·・-])*$/u.test(name) &&
    !/\p{Default_Ignorable_Code_Point}/u.test(name) && [...name].length <= 24 ? name : null;
}
export const day = (ms) => new Date(ms).toISOString().slice(0, 10);
export function periods(ms) {
  const today = day(ms);
  const month = today.slice(0, 7);
  return [today, month, day(Date.parse(month + '-01') - 1).slice(0, 7)];
}
export const tiers = [
  'Private',
  'Free',
  'Starter',
  'Builder',
  'Power',
  'Studio',
  'Unlimited',
];
const valid = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e13;
export function merge(files, now = Date.now()) {
  const sessions = new Map();
  const [today] = periods(now);
  let partial = false;
  for (const file of files) {
    if (
      file?.version !== 1 ||
      !Array.isArray(file.rows) ||
      file.rows.length > 100000
    )
      throw Error('Invalid League file');
    partial ||= file.partial === true;
    for (const row of file.rows) {
      if (!row || typeof row !== 'object') throw Error('Invalid League row');
      const {
        date,
        source,
        key,
        model,
        total,
        cache,
        output,
        write, reasoning, check,
      } = row;
      const parsedDate = typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date) ? Date.parse(date) : NaN;
      if (
        !Number.isFinite(parsedDate) ||
        date > today ||
        day(parsedDate) !== date ||
        typeof source !== 'string' || !Object.hasOwn(boardSources, source) ||
        typeof key !== 'string' ||
        !/^[0-9a-f]{32}$/.test(key) ||
        modelBucket(model) !== model ||
        !valid(total) ||
        !total ||
        !(cache === null || valid(cache)) ||
        !(output === null || valid(output)) ||
        !valid(write) ||
        (reasoning!==undefined && (!valid(reasoning)||output===null||reasoning>output)) ||
        (cache ?? 0) + (output ?? 0) + write > total
      )
        throw Error('Invalid League row');
      const fields=['base','turns','compared','missing','different','resets'];
      if (check !== undefined && (source !== 'codex' || !check ||
          !fields.every(k=>valid(check[k])) || check.base>total || check.different>check.compared ||
          check.resets>check.compared+check.missing)) throw Error('Invalid counter check');
      const id = [source, key, date, model].join('/');
      // A mirrored session is one cumulative daily reading, not two.
      if ((sessions.get(id)?.total ?? 0) < total)
        sessions.set(id, {
          date,
          source,
          key,
          model,
          total,
          cache,
          output,
          write,
          ...(check ? {check:Object.fromEntries(fields.map(k=>[k,check[k]]))} : {}),
          ...(reasoning===undefined?{}:{reasoning}),
        });
    }
  }
  return { version: 1, partial, rows: [...sessions.values()] };
}

export function summarize(file, period) {
  let total = 0,
    cache = 0,
    output = 0,
    write = 0,
    known = 0,
    value = 0,
    netCacheSavingsUsd = 0,
    priced = 0;
  const active = new Set();
  const bySource = Object.fromEntries(Object.keys(boardSources).map(id => [id, 0]));
  const byModel = {};
  for (const r of file.rows) {
    const included = typeof period === 'string'
      ? r.date.startsWith(period)
      : r.date >= period.start && r.date <= period.end;
    if (!included) continue;
    active.add(r.date);
    total += r.total;
    if (!Number.isSafeInteger(total))
      throw Error('Total exceeds supported range');
    bySource[r.source] += r.total;
    byModel[r.model] = (Object.hasOwn(byModel, r.model) ? byModel[r.model] : 0) + r.total;
    if (r.cache === null || r.output === null) continue;
    known += r.total;
    cache += r.cache;
    output += r.output;
    write += r.write;
    const price = priceRow(r);
    if (!price) continue;
    priced += r.total;
    value += price.costUsd;
    if (price.netCacheSavingsUsd === null) netCacheSavingsUsd = null;
    else if (netCacheSavingsUsd !== null) netCacheSavingsUsd += price.netCacheSavingsUsd;
  }
  return {
    period,
    total,
    cache,
    output,
    write,
    known,
    priced,
    value,
    netCacheSavingsUsd: priced ? netCacheSavingsUsd : null,
    bySource,
    byModel,
    days: active.size,
    partial: file.partial,
    fresh: known - cache - output - write,
    unknown: total - known,
  };
}

// The only data allowed on the wire. Do not serialize a local report.
export function submission(report, tier) {
  if (
    !tiers.includes(tier) ||
    report.partial ||
    !Number.isSafeInteger(report.total) ||
    report.total < 1000 ||
    report.total > 1e13
  )
    throw Error('A complete scan with at least 1K tokens is required.');
  return {
    period: report.period,
    thousands: Math.floor(report.total / 1000),
    tier,
  };
}

// "8.25M", "999.95K", "1M": rounded, on the report page and in the League view alike.
const compactly = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
export const compact = (n) => compactly.format(n);
