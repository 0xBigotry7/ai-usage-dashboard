import { amountOf, modelName } from './card.mjs';
import { boardSources as sources, modelBucket } from './stats.mjs';

// In place of a first complete day: files were unreadable, so no day is sure to be whole.
export const unread = '9999-01-01';

// The title on the share card: one dry remark on how a period was worked, drawn
// from the counters alone. docs/league.md publishes the rules, so that anyone can
// check their own card.
const DAY = 86400000;
const shift = (date, days) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
const daysFrom = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
const sum = (rows, of = (row) => row.total) => rows.reduce((total, row) => total + of(row), 0);
const between = (rows, from, to) => rows.filter((row) => row.date >= from && row.date <= to);
/** Totals by a property, as [name, tokens] from most to least. */
function ranked(rows, property) {
  const totals = new Map();
  for (const row of rows) totals.set(row[property], (totals.get(row[property]) ?? 0) + row.total);
  return [...totals].sort((a, b) => b[1] - a[1]);
}
/** The same for models. "other" stands for many models and is no name. */
const models = (rows) => ranked(rows.filter((row) => row.model !== 'other'), 'model');
const activeDays = (rows) => new Set(rows.map((row) => row.date)).size;
const firstDays = (rows, property) => {
  const first = new Map();
  for (const row of rows) if (!(first.get(row[property]) <= row.date)) first.set(row[property], row.date);
  return first;
};
const families = { gpt: 'GPT', claude: 'Claude', gemini: 'Gemini', kimi: 'Kimi' };
const family = (model) => /^(gpt|claude|gemini|kimi)/.exec(model)?.[0];

// Median tokens per developer and week, as printed in Jellyfish's "AI Engineering
// Trends", December 2026 edition: "The median developer consumed 61M tokens per
// week in November". The field grows fast, so the figure is used for two months.
export const median = { tokens: 61e6, month: '2026-11', until: '2027-01-31' };
/**
 * Tokens per week of a period, or null when it cannot stand beside the published
 * median: under a week, over two months, or too far from the month it was taken in.
 */
export function weeklyRate(total, days, end) {
  return days >= 7 && days <= 62 && end >= median.month && end <= median.until ? (total / days) * 7 : null;
}

/**
 * `completeSince` with an imported report added. Its rows reach back to their first
 * day only, and to no day at all when the other device could not read everything.
 */
export function withImports(completeSince = {}, { rows, partial }) {
  const since = { ...completeSince };
  for (const [tool, first] of firstDays(rows, 'source')) {
    const from = partial ? unread : first;
    if (!(since[tool] >= from)) since[tool] = from;
  }
  return since;
}

/** The new model that took over, or that got a small share beside the old one. */
function newcomers({ rows, inside, start, last, total, complete }) {
  const found = { promoted: null, tried: null };
  const firstOfTool = firstDays(rows, 'source');
  for (const [model, day] of firstDays(rows, 'model')) {
    if (model === 'other' || day < shift(start, 3) || day > shift(last, -3)) continue;
    // New in these logs only if they reach two complete weeks further back.
    const tool = rows.find((row) => row.model === model && row.date === day).source;
    if (firstOfTool.get(tool) > shift(day, -14) || (complete[tool] ?? '') > shift(day, -14)) continue;
    // Counters that an older version saved have no name for some of these models.
    if (modelBucket(model) === 'other' && between(rows, shift(day, -14), shift(day, -1))
      .some((row) => row.source === tool && row.model === 'other')) continue;
    const own = inside.filter((row) => row.model === model), tokens = sum(own);
    const before = between(inside, start, shift(day, -1)), after = between(inside, day, last);
    const [old] = models(before);
    if (activeDays(own) < 3 || activeDays(before) < 3 || !old || old[1] < 0.5 * sum(before)) continue;
    const share = tokens / sum(after), facts = { model, day, share };
    if (share >= 0.6) found.promoted ??= facts;
    else if (share >= 0.05 && share <= 0.3 && tokens >= Math.max(1e6, 0.01 * total) && models(after)[0][0] === old[0]) found.tried ??= facts;
  }
  return found;
}

/** The longest run of days without a record that lies between two active days. */
function longestGap(dates) {
  let gap = { length: 0 };
  for (let i = 1; i < dates.length; i++) {
    const length = daysFrom(dates[i - 1], dates[i]) - 2;
    if (length > gap.length) gap = { length, from: shift(dates[i - 1], 1), to: shift(dates[i], -1), back: dates[i], before: i, after: dates.length - i };
  }
  return gap;
}

// In the order in which they are checked: what happened once, the trend, the shape
// of the days, the mix, attendance, new models, and last what mostly describes the
// tool. Each returns the figures for its sentence, or nothing.
const rules = {
  'new-management'({ inside, start, last, span, total }) {
    if (span < 14) return;
    const half = Math.floor(span / 2), turn = shift(start, half);
    const sides = [between(inside, start, shift(turn, -1)), between(inside, turn, last)].map((rows) => {
      const all = sum(rows), [tool, tokens] = ranked(rows, 'source')[0] ?? [];
      return { tool, share: tokens / all, steady: activeDays(rows) >= 3 && all >= 0.15 * total && tokens >= 0.6 * all };
    });
    const [old, now] = sides;
    if (old.steady && now.steady && old.tool !== now.tool) return { old, now, first: half, then: span - half };
  },
  absence({ dates, span }) {
    const gap = longestGap(dates);
    if (span >= 21 && gap.length >= 10 && gap.before >= 3 && gap.after >= 2 && dates.length >= 0.5 * (span - gap.length)) return gap;
  },
  'scaled-up': ({ dates, span, total, previous }) =>
    span >= 14 && previous?.total >= 1e6 && total >= 2 * previous.total && dates.length >= 5 && previous.days >= 5 &&
    { span, times: total / previous.total },
  'touching-grass': ({ span, total, previous }) =>
    span >= 14 && previous?.total >= 1e7 && total <= 0.5 * previous.total && { span, share: 1 - total / previous.total },
  deadline({ dates, start, wholeMonth, lastWeek }) {
    if (wholeMonth && dates.length >= 4 && dates.filter((date) => date <= shift(start, 14)).length >= 2 && lastWeek >= 0.5) return { share: lastWeek };
  },
  'big-bang'({ inside, dates, span, total }) {
    const [day, tokens] = ranked(inside, 'date')[0];
    if (span >= 14 && dates.length >= 6 && tokens >= 0.4 * total) return { day, share: tokens / total, rest: span - 1 };
  },
  'early-promise': ({ dates, span, firstWeek, lastWeek }) =>
    span >= 21 && dates.length >= 6 && firstWeek >= 0.5 && lastWeek <= 0.1 && { share: firstWeek, late: lastWeek },
  'no-diff': ({ span, total, previous }) =>
    span >= 14 && previous?.total >= 1e7 && Math.abs(total - previous.total) <= 0.05 * previous.total &&
    { span, share: Math.abs(total / previous.total - 1) },
  manager({ tools, total }) {
    const staff = tools.filter(([, tokens]) => tokens >= 0.1 * total);
    if (staff.length >= 3) return { staff: staff.map(([tool, tokens]) => ({ tool, share: tokens / total })) };
  },
  'dual-boot': ({ tools: [one, two], total }) =>
    two?.[1] >= 0.35 * total && { one: { tool: one[0], share: one[1] / total }, two: { tool: two[0], share: two[1] / total } },
  'round-robin'({ named, total }) {
    const used = named.filter(([, tokens]) => tokens >= 0.05 * total);
    if (used.length >= 4 && named[0][1] <= 0.5 * total) return { count: used.length, share: named[0][1] / total };
  },
  'lock-in'({ named, total }) {
    for (const maker of Object.keys(families)) {
      const own = named.filter(([model]) => family(model) === maker), tokens = own.reduce((all, [, n]) => all + n, 0);
      const count = own.filter(([, n]) => n >= 0.05 * total).length;
      if (tokens >= 0.95 * total && count >= 3) return { family: families[maker], count, share: tokens / total };
    }
  },
  rare: ({ dates, span }) => span >= 14 && dates.length <= 0.25 * span && { days: dates.length, span },
  regular: ({ dates, span }) => span >= 14 && dates.length >= 0.9 * span && { days: dates.length, span },
  'straight-to-prod': ({ arrivals }) => arrivals.promoted,
  canary: ({ arrivals }) => arrivals.tried,
  overthinker({ inside }) {
    const output = (rows) => sum(rows, (row) => row.output ?? 0);
    // Only some tools report their reasoning, and it has to speak for the period.
    const tool = [...new Set(inside.map((row) => row.source))].find((id) => output(inside.filter((row) => row.source === id)) >= 0.8 * output(inside));
    const rows = inside.filter((row) => row.source === tool), written = output(rows);
    if (written < 1e5 || rows.some((row) => row.reasoning == null)) return;
    const share = sum(rows, (row) => row.reasoning) / written;
    if (share >= 0.6) return { tool, share };
  },
  're-reader'({ inside, total }) {
    const share = sum(inside, (row) => row.cache ?? 0) / total;
    if (share >= 0.97 && inside.every((row) => row.cache != null && row.output != null)) return { share };
  },
  'bus-factor': ({ named, total }) => named[0]?.[1] >= 0.95 * total && { model: named[0][0], share: named[0][1] / total },
  normal: ({ dates, span, total }) => ({ days: dates.length, span, daily: total / dates.length }),
};

/**
 * The titles a period has earned as { id, ...figures }, the one to print first.
 * `rows` is everything that was read, `range` the period, `today` the present UTC day.
 *
 * Logs that are gone would fake most titles: shares shift, days vanish, trends bend.
 * `completeSince` holds the first day from which the rows of a tool are complete, a day
 * still to come when files could not be read. A period that starts before it can only be
 * "regular", as missing logs only hide active days. `race` is a place in a circle, see closeRace().
 */
export function titlesOf(rows, range, today, { completeSince = {}, race } = {}) {
  const end = range.end < today ? range.end : today, inside = between(rows, range.start, end);
  const dates = [...new Set(inside.map((row) => row.date))].sort(), total = sum(inside), { start } = range;
  // Today counts once it has a record, so that a morning is no missed day.
  const last = end < today || dates.at(-1) === today ? end : shift(today, -1), span = daysFrom(start, last);
  if (!total || span < 7) return [];
  const began = firstDays(rows, 'source');
  // A tool whose first row comes a week after its logs begin was not in use before.
  const covered = (day) => [...began].every(([tool, first]) => {
    const since = completeSince[tool] ?? '';
    return since <= day || first >= shift(since, 7);
  });
  const only = (id, facts) => (facts ? [{ id, ...facts }] : []);
  // A tool that could not be read at all has no rows to ask about.
  const blind = Object.values(completeSince).some((since) => since > today);
  if (blind || !covered(start)) return only('regular', rules.regular({ dates, span }));
  if (total < 1e4) return only('hello', { total });
  if (total < 1e6) return only('by-hand', { total });

  const earlier = between(rows, shift(start, -span), shift(start, -1)), share = (from, to) => sum(between(inside, from, to)) / total;
  const facts = {
    rows, inside, dates, total, start, last, span, complete: completeSince,
    previous: covered(shift(start, -span)) ? { total: sum(earlier), days: activeDays(earlier) } : null,
    wholeMonth: end < today && start.endsWith('-01') && shift(end, 1).endsWith('-01') && start.slice(0, 7) === end.slice(0, 7),
    firstWeek: share(start, shift(start, 6)), lastWeek: share(shift(last, -6), last),
    tools: ranked(inside, 'source'), named: models(inside),
  };
  facts.arrivals = newcomers(facts);
  const earned = Object.entries(rules).flatMap(([id, rule]) => only(id, rule(facts)));
  // Everyone passes the last rule, so it is a title only for want of another.
  if (earned.length > 1) earned.pop();
  // Two that depend on other people are offered and never printed unasked.
  const weekly = weeklyRate(total, span, last);
  if (weekly && Math.abs(weekly / median.tokens - 1) <= 0.1) earned.push({ id: 'median', weekly, optional: true });
  if (race && dates.length >= 3) earned.push({ id: 'half-a-length', ...race, optional: true });
  return earned;
}

/**
 * Whether a place in a circle is within a day's usage of the next one, up or down.
 * `scores` are the circle's totals and `own` the user's among them.
 */
export function closeRace(scores, own, days) {
  const near = (own / days) * 0.75, above = scores.filter((score) => score > own), below = scores.filter((score) => score < own);
  const place = above.length + 1;
  if (scores.filter((score) => score === own).length > 1) return { place, race: 'tied' };
  if (above.length) return Math.min(...above) - own < near ? { place, race: 'behind' } : null;
  return below.length && own - Math.max(...below) < near ? { place, race: 'ahead' } : null;
}

const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const percent = (share) => Math.floor(share * 100 + 1e-9) + '%';

/** A title in the reader's language: its name and the sentence with the figures. */
export function titleWords(title, t, language) {
  const date = (day) => new Date(day).toLocaleDateString(language, { month: 'long', day: 'numeric', timeZone: 'UTC', numberingSystem: 'latn' });
  const amount = (tokens) => { const [number, unit] = amountOf(Math.floor(tokens), language); return number + (/^(zh|ja|ko)/.test(language) && unit ? ' ' : '') + unit; };
  const say = (name, line, values = {}) => ({ id: title.id, name, line: fill(line, values) });
  const share = title.share === undefined ? '' : percent(title.share), { days, span } = title;
  switch (title.id) {
    case 'hello': return say(t('Hello, World', '打了个招呼'),
      t('{total} tokens. That’s a hello.', '累计 {total} 个 token。模型刚说完你好，你就走了。'), { total: amount(title.total) });
    case 'by-hand': return say(t('Hand-Rolled', '古法编程'),
      t('{total} tokens in the local logs. The rest was presumably typed by hand.', '本地日志里只有 {total} token，其余疑似古法手写，建议申遗。'), { total: amount(title.total) });
    case 'new-management': return say(t('Under New Management', '换主力了'),
      t('{old} had {oldShare} of the first {first} days; {now} had {nowShare} of the last {then}. No announcement was made.', '前 {first} 天主力是 {old}（{oldShare}），后 {then} 天换成 {now}（{nowShare}）。交接文档没写。'),
      { first: title.first, then: title.then, old: sources[title.old.tool], oldShare: percent(title.old.share), now: sources[title.now.tool], nowShare: percent(title.now.share) });
    case 'absence': return say(t('Unexplained Absence', '断线重连'),
      t('Nothing from {from} to {to}, {length} days in a row. Back on {back}, no note.', '{from}到{to}，连续 {length} 天没有任何记录。{back}重新上线，未作说明。'),
      { from: date(title.from), to: date(title.to), back: date(title.back), length: title.length });
    case 'scaled-up': return say(t('Scaled Up', '加更'),
      t('{times}× the {span} days before. Nobody filed a capacity request.', '是前 {span} 天的 {times} 倍。没人催更，是自己要加的。'),
      { span, times: (Math.floor(title.times * 10) / 10).toLocaleString('en-US') });
    case 'touching-grass': return say(t('Touching Grass', '大睡特睡'),
      t('Down {share} on the {span} days before. Rumoured to have gone outside.', '比前 {span} 天少了 {share}，疑似在践行大睡理论：AI 负责卷，人负责睡。'), { span, share });
    case 'deadline': return say(t('Deadline-Driven', 'DDL 驱动'),
      t('{share} of the month landed in its last 7 days. The classic methodology.', '全月 {share} 的 token 花在最后 7 天。月初的时候，一切都还来得及。'), { share });
    case 'big-bang': return say(t('Big-Bang Release', '一波流'),
      t('{share} of it landed on {day}. The other {rest} days were staging.', '{share} 都砸在{day}这一天，其余 {rest} 天在发育。'), { share, day: date(title.day), rest: title.rest });
    case 'early-promise': return say(t('Early Promise', '高开低走'),
      t('{share} in the first week, {late} in the last 7 days. Tailed off.', '头 7 天占了 {share}，最后 7 天只剩 {late}，开局即巅峰。'), { share, late: percent(title.late) });
    case 'no-diff': return title.share < 0.01
      ? say(t('No Diff', '不吃压力'), t('Within 1% of the {span} days before. Nothing to review.', '和前 {span} 天相差不到 1%。谁催都是这个节奏。'), { span })
      : say(t('No Diff', '不吃压力'), t('{share} off the {span} days before. Nothing to review.', '和前 {span} 天只差 {share}。谁催都是这个节奏。'), { span, share });
    case 'manager': return say(t('Middle Manager', '带团队了'),
      t('{count} direct reports: {staff}.', '手下 {count} 名数字员工：{staff}。'),
      { count: title.staff.length, staff: title.staff.map(({ tool, share: part }, i) => fill(t('{tool} {share}', '{number} 号 {tool} {share}'), { number: i + 1, tool: sources[tool], share: percent(part) })).join(t(', ', '，')) });
    case 'dual-boot': return say(t('Dual Boot', '双持'),
      t('{one} {oneShare}, {two} {twoShare}. No default OS selected.', '{one} {oneShare}，{two} {twoShare}。一手一个，谁也不是备机。'),
      { one: sources[title.one.tool], oneShare: percent(title.one.share), two: sources[title.two.tool], twoShare: percent(title.two.share) });
    case 'round-robin': return say(t('Round-Robin', '负载均衡'),
      t('{count} models in rotation. The busiest got {share}.', '{count} 个模型轮着上，最多的也只占 {share}。没有主力，全是兜底。'), { count: title.count, share });
    case 'lock-in': return title.share === 1
      ? say(t('Vendor Lock-In', '全家桶'), t('{count} {family} models and nothing else. Self-inflicted.', '{family} 家 {count} 个模型全包了，别家一口没碰。'), title)
      : say(t('Vendor Lock-In', '全家桶'), t('{count} {family} models, {share} between them. Self-inflicted.', '{family} 家 {count} 个模型包了 {share}，别家加起来不到 {rest}%。'),
        { ...title, share, rest: 100 - parseInt(share, 10) });
    case 'rare': return say(t('Rare Sighting', '偶现'),
      t('Seen on {days} of {span} days. Uses AI like hot sauce.', '{span} 天只出现了 {days} 天。属于偶现，暂时无法稳定复现。'), { days, span });
    case 'regular': return days === span
      ? say(t('The Regular', '日更'), t('{span} days out of {span}. Nobody asked.', '{span} 天一天没落，全勤奖不知道找谁领。'), { span })
      : say(t('The Regular', '日更'), t('Showed up {days} of {span} days. Attendance nobody asked for.', '{span} 天更了 {days} 天，可惜没有全勤奖。'), { days, span });
    case 'straight-to-prod': return say(t('Straight to Prod', '直接全量'),
      t('{model} first showed up on {day} and has had {share} since. No canary.', '{model} {day}第一次出现在日志里，此后 {share} 的 token 都归它。灰度都没做。'), { model: modelName(title.model), day: date(title.day), share });
    case 'canary': return say(t('Canary Release', '灰度发布'),
      t('{model} first appeared on {day}. Rolled out to {share} so far.', '{model} {day}出现在日志里，目前放量到 {share}，主力还没换。'), { model: modelName(title.model), day: date(title.day), share });
    case 'overthinker': return say(t('Overthinker', '已深度思考'),
      t('{share} of what {tool} wrote, it wrote to itself.', '{tool} 写的东西里，{share} 是没给你看的内心戏。'), { tool: sources[title.tool], share });
    case 're-reader': return say(t('The Re-reader', '缓存友好型'),
      t('{share} of these tokens were the model re-reading what it already had. Cache hit.', '{share} 的 token 是模型在重读上下文。同一份材料，温故而知新。'), { share });
    case 'bus-factor': return say(t('Bus Factor: 1', '单点故障'),
      t('{share} on {model}. No failover configured.', '{share} 都压在 {model} 上。主力一个，兜底为零。'), { model: modelName(title.model), share });
    case 'median': return say(t('p50', '中位数本人'),
      t('About {weekly} a week; the published median is {median}. Somebody has to be the median.', '每周约 {weekly}，公开的中位数是 {median}。不多不少，卡在中间。'), { weekly: amount(title.weekly), median: amount(median.tokens) });
    case 'half-a-length': return title.race === 'tied'
      ? say(t('Half a Length', '半个身位'), t('Level at #{place}, to the nearest thousand.', '和别人并列第 {place}，千位以上分毫不差。'), title)
      : title.race === 'ahead'
        ? say(t('Half a Length', '半个身位'), t('Less than a day clear of second. Best not to look back.', '只领先第 2 名不到我一天的量，建议别回头。'))
        : say(t('Half a Length', '半个身位'), t('Less than a day of my usage behind #{place}. They may have noticed.', '离第 {place} 名只差我不到一天的量，对方应该已经感觉到了。'), { place: title.place - 1 });
    default: return say(t('Suspiciously Normal', '纯过日子人'),
      t('Active on {days} of {span} days, {daily} a day. Nothing out of range. LGTM.', '活跃 {days} 天，日均 {daily}，没有一项指标出格。该用就用，用完过日子。'), { days, span, daily: amount(title.daily) });
  }
}

/** The line that places a period above the published median, or nothing. */
export function medianLine(total, days, end, t, language) {
  const weekly = weeklyRate(total, days, end);
  if (!weekly || weekly <= median.tokens) return;
  const month = new Date(median.month).toLocaleDateString(language, { year: 'numeric', month: 'long', timeZone: 'UTC', numberingSystem: 'latn' });
  return fill(t('Ahead of half the developers Jellyfish tracks · {month} · estimate', '超过一半的企业开发者 · 按 Jellyfish {month}中位数估算'), { month });
}
