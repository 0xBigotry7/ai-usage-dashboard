// USD per million tokens. Reference scenario: standard short context,
// 5-minute Claude and 30-minute GPT-6.2 cache writes. Unknown models never inherit a family price.
export const rates = new Map([
  ['gpt-5.2-codex', [1.75, 0.175, 14, 0]],
  ['gpt-5.4', [2.5, 0.25, 15, 0]],
  ['gpt-5.5', [5, 0.5, 30, 0]],
  ['gpt-6.2-sol', [2, 0.1, 10, 2.5]],
  ['claude-sonnet-4-5', [3, 0.3, 15, 3.75]],
  ['claude-sonnet-4-6', [3, 0.3, 15, 3.75]],
  ['claude-opus-4-6', [5, 0.5, 25, 6.25]],
]);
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
  const [today, , previous] = periods(now);
  let partial = false;
  for (const file of files) {
    if (
      file?.version !== 1 ||
      !Array.isArray(file.rows) ||
      file.rows.length > 100000
    )
      throw Error('Invalid League file');
    partial ||= file.partial === true;
    for (const {
      date,
      source,
      key,
      model,
      total,
      cache,
      output,
      write,
    } of file.rows) {
      if (
        !/^\d{4}-\d\d-\d\d$/.test(date) ||
        date > today ||
        day(Date.parse(date)) !== date ||
        !['claude', 'codex'].includes(source) ||
        typeof key !== 'string' ||
        !/^[0-9a-f]{32}$/.test(key) ||
        !(rates.has(model) || model === 'other') ||
        !valid(total) ||
        !total ||
        !(cache === null || valid(cache)) ||
        !(output === null || valid(output)) ||
        !valid(write) ||
        (cache ?? 0) + (output ?? 0) + write > total
      )
        throw Error('Invalid League row');
      if (date < previous) continue;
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
    priced = 0;
  const active = new Set();
  const bySource = { codex: 0, claude: 0 };
  for (const r of file.rows) {
    if (!r.date.startsWith(period)) continue;
    active.add(r.date);
    total += r.total;
    if (!Number.isSafeInteger(total))
      throw Error('Total exceeds supported range');
    bySource[r.source] += r.total;
    if (r.cache === null || r.output === null) continue;
    known += r.total;
    cache += r.cache;
    output += r.output;
    write += r.write;
    const rate = rates.get(r.model);
    if (!rate || (r.write > 0 && !rate[3])) continue;
    priced += r.total;
    value +=
      ((r.total - r.cache - r.output - r.write) * rate[0] +
        r.cache * rate[1] +
        r.output * rate[2] +
        r.write * rate[3]) /
      1e6;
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
    bySource,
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
