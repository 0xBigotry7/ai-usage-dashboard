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
// Do not add to this list. Over a name that is not in it, a service up to 1.5.1
// refuses a whole upload, and an app up to 1.5.1 stops its sync if the session
// also has a row 'other'. And a row that changes its name is counted twice. New
// names go into `laterNames`.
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
// Public names from after that list, each in full. Such a model is still counted
// in the row 'other', and the row says in `parts` how much of it goes by which
// name. So its total is the same in every version, and no token counts twice.
// Whatever is listed here may leave the computer: only names that the vendor
// publishes, never a pattern.
export const laterNames = new Set([
  'claude-mythos-5', 'claude-mythos-5-1', 'claude-mythos-5-2',
  'gpt-5.5-cyber-preview', 'gpt-5.6-cyber', 'gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-6-cyber', 'gpt-6-luna',
  'gpt-6-rosalind', 'gpt-6.1-terra', 'gpt-6.2-cyber', 'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest',
  'codex-auto-review', 'codex-mini-latest',
  'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-helium', 'gemini-helium',
  'kimi-code', 'kimi-for-coding', 'kimi-for-coding-highspeed', 'kimi-k2-0711-preview', 'kimi-k2-0905-preview',
  'kimi-k2-thinking', 'kimi-k2-thinking-turbo', 'kimi-k2-turbo-preview', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed',
  'kimi-k3.1-pro-highspeed',
  'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4.1-flash',
  'glm-4.5v', 'glm-4.6v', 'glm-4.6v-flash', 'glm-4.6v-flashx', 'glm-5v-turbo', 'big-pickle',
  'qwen3-235b-a22b-instruct-2507', 'qwen3-235b-a22b-thinking-2507', 'qwen3-coder-30b-a3b-instruct',
  'qwen3-coder-480b-a35b-instruct', 'qwen3-coder-next',
  'seed-2-0-code-preview', 'seed-2-0-lite', 'seed-2-0-mini', 'seed-2-0-pro', 'doubao-seed-2.0-mini',
  'dola-seed-2.0-code', 'dola-seed-2.0-lite', 'dola-seed-2.0-pro', 'dola-seed-2-1-turbo',
  'grok-4-1-fast', 'grok-build-0.1', 'grok-build-latest',
]);
const isPublic = (name) => laterNames.has(name) || (name !== 'other' && modelBucket(name) === name);
// What tools write around a name without changing the price: the vendor in front,
// and at the end the mark of the long context, a date or an effort.
const vendor = /^(?:openrouter\/)?(?:openai|anthropic|google|kimi-code|moonshot|moonshotai|deepseek|deepseek-ai|z-ai|zai|zai-org|zai-coding-plan|zhipu|zhipuai|minimax|minimaxai|qwen|alibaba|bytedance|bytedance-seed|x-ai|xai)\//;
const wrapping = /(?:\[1m\]|-20\d\d-\d\d-\d\d|-20\d{6}|-\d{4}|-?\((?:minimal|low|medium|high|xhigh|thinking)\)|-(?:minimal|low|medium|high|xhigh|thinking|tiered))$/;
/** The public name of a model as a tool wrote it, or null for any other name. */
export function publicName(raw) {
  const first = reportModel(raw);
  if (first !== 'other') return first;
  // The first list is a pattern. With something around it, a name has to be in the price list.
  let name = String(raw ?? '').trim().toLowerCase().replace(/^other:/, '').replace(vendor, '').replace(/\s+/g, '-');
  for (;;) {
    if (rates.has(name)) return name;
    const alias = Object.hasOwn(MODEL_ALIASES, name) ? MODEL_ALIASES[name] : name.replace(/^(claude-[a-z]+-\d+)\.(\d+)$/, '$1-$2');
    if (rates.has(alias)) return alias;
    const shorter = name.replace(wrapping, '');
    if (shorter === name) return null;
    name = shorter;
  }
}
// Where rows have no `parts`, as in sync, a part is a row of its own. The mark
// says that the row 'other' counts its tokens already.
export const partMark = 'other:';
export const isPart = (model) =>
  typeof model === 'string' && model.startsWith(partMark) && isPublic(model.slice(partMark.length));

// Only exact public names and declared aliases can get a price on a report.
// The catalog must never widen the set of names allowed onto the wire.
const catalog = { ...ARCHIVED_MODEL_PRICING, ...BASELINE_MODEL_PRICING };
const prices = new Map();
export const rates = new Map();
for (const name of new Set([...Object.keys(catalog), ...Object.keys(MODEL_ALIASES)])) {
  if (!isPublic(name)) continue;
  const pricing = catalog[MODEL_ALIASES[name] ?? name];
  if (!pricing) continue;
  prices.set(name, { pricing, standard: standardRates(pricing) });
  rates.set(name, [pricing.input, pricing.cacheRead, pricing.output, pricing.cacheWrite]);
}
// Everything that decides on a name, for what an app with other rules saved.
export const nameRules = [...rates.keys(), ...Object.keys(MODEL_ALIASES), vendor.source, wrapping.source].join();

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
const validCounts = ({ total, cache, output, write, reasoning }) =>
  valid(total) && (cache === null || valid(cache)) && (output === null || valid(output)) && valid(write) &&
  (reasoning === undefined || (valid(reasoning) && output !== null && reasoning <= output)) &&
  (cache ?? 0) + (output ?? 0) + write <= total;

// What is left of a row without one of its parts, or null if the part does not
// fit: the two can come from different readings of a session.
function without(row, part) {
  const minus = (all, own) => all === null ? null : own === null ? NaN : all - own;
  const write = row.write - part.write;
  const left = {
    total: row.total - part.total,
    cache: minus(row.cache, part.cache),
    output: minus(row.output, part.output),
    // A row without a split can hold a part whose split is known.
    write: row.cache === null && row.output === null ? Math.max(0, write) : write,
    ...(row.reasoning === undefined ? {} : { reasoning: row.reasoning - (part.reasoning ?? 0) }),
  };
  return validCounts(left) ? left : null;
}
// The named parts of a row, and the rest. They can come from several readings of
// its session and day: of one name the largest that fits counts. Together they
// never hold more than the row, so a name cannot add a token. Names that this
// version does not know stay in the rest.
function divide(row, named) {
  const readings = [];
  for (const part of named) {
    if (!part || typeof part.model !== 'string' || !isPublic(part.model)) continue;
    const { model, total, cache = null, output = null, write, reasoning } = part;
    const counts = { model, total, cache, output, write: write ?? 0,
      ...(reasoning == null || row.reasoning === undefined ? {} : { reasoning }) };
    if (total && validCounts(counts)) readings.push(counts);
  }
  const parts = new Map();
  let rest = row;
  for (const part of readings.sort((a, b) => b.total - a.total || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))) {
    const left = parts.has(part.model) ? null : without(rest, part);
    if (!left) continue;
    parts.set(part.model, part);
    rest = { ...rest, ...left };
  }
  return { parts: [...parts.values()], rest };
}
export const partsOf = (row, ...readings) => divide(row, readings.flat()).parts;

/** A row as it is shown and priced: one for each of its names, and one for the rest. */
export function pieces(row) {
  if (!row?.parts?.length) return [row];
  const { parts, rest } = divide(row, row.parts);
  const list = [...parts, rest].filter((part) => part.total).map((part) => {
    const piece = { ...row, ...part };
    if (part.reasoning === undefined) delete piece.reasoning;
    delete piece.parts;
    delete piece.check;
    return piece;
  });
  // The check of a Codex session stays whole, at one of them.
  if (row.check) list[0].check = row.check;
  return list;
}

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
        !total ||
        !validCounts(row)
      )
        throw Error('Invalid League row');
      const fields=['base','turns','compared','missing','different','resets'];
      if (check !== undefined && (source !== 'codex' || !check ||
          !fields.every(k=>valid(check[k])) || check.base>total || check.different>check.compared ||
          check.resets>check.compared+check.missing)) throw Error('Invalid counter check');
      const id = [source, key, date, model].join('/');
      const known = sessions.get(id);
      // A mirrored session is one cumulative daily reading, not two.
      const larger = (known?.total ?? 0) >= total ? known : {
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
      };
      // Either reading can know a name: an older app saves the counts alone.
      if (model === 'other') {
        const parts = partsOf(larger, known?.parts, row.parts);
        if (parts.length) larger.parts = parts;
        else delete larger.parts;
      }
      sessions.set(id, larger);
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
  for (const r of file.rows.flatMap(pieces)) {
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
