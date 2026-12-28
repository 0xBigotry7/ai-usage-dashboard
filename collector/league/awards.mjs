import { cardWords, formatTierLabel, singularityMultiplier, tierOf, tiers } from './card.mjs';
import { compact, priceRow } from './stats.mjs';

const DAY = 86400000;
const clamp = (v) => Math.min(1, Math.max(0, v));

const RARITY_RANK = { mythic: 4, epic: 3, rare: 2, common: 1 };
const FOUNDATIONAL_IDS = ['ignition', 'polyglot', 'orbit', 'surge', 'momentum', 'titan'];

export const CATEGORY_FILTERS = ['all', 'unlocked', 'daily', 'weekly', 'streaks', 'milestones', 'efficiency'];

export function matchesFilter(badge, filter) {
  if (!filter || filter === 'all') return true;
  if (filter === 'unlocked') return badge.earned;
  if (filter === 'streaks') return badge.category === 'streaks' || badge.category === 'consistency';
  return badge.category === filter;
}

function isoDateMs(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) return NaN;
  const ms = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(ms)) return NaN;
  return new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

function formatUtcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function isoWeekMonday(ms) {
  const offset = (new Date(ms).getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  return formatUtcDay(ms - offset * DAY);
}

function thresholdStreak(sortedDays, minDaily, targetDays) {
  let run = 0;
  let best = 0;
  let prevMs = NaN;
  let earnedDate = null;
  for (const [date, count, ms] of sortedDays) {
    if (count >= minDaily) {
      run = ms - prevMs === DAY ? run + 1 : 1;
      prevMs = ms;
      if (run > best) best = run;
      if (run >= targetDays && !earnedDate) earnedDate = date;
    } else {
      run = 0;
      prevMs = NaN;
    }
  }
  return {
    best,
    earned: best >= targetDays,
    progress: clamp(best / targetDays),
    current: best,
    target: targetDays,
    earnedDate,
  };
}

function aggregateDays(rows, predicate) {
  const map = new Map();
  for (const row of rows) {
    if (!row || !row.total || row.total <= 0) continue;
    if (predicate && !predicate(row)) continue;
    const ms = isoDateMs(row.date);
    if (!Number.isFinite(ms)) continue;
    map.set(row.date, (map.get(row.date) || 0) + row.total);
  }
  const sorted = [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, total]) => [date, total, Date.parse(date + 'T00:00:00Z')]);
  return { map, sorted };
}

/** Picks up to 6 showcase badges for the share card: rarest earned first, then foundational slots. */
export function pickShowcase(list) {
  const byId = new Map(list.map((item) => [item.id, item]));
  const earned = list.filter((item) => item.earned);
  // Sort rarest first; within the same rarity favor distinct categories for visual variety.
  const ranked = [...earned].sort((a, b) => RARITY_RANK[b.rarity] - RARITY_RANK[a.rarity]);
  const picked = [];
  const usedIds = new Set();
  const seenCats = new Set();
  for (const rarity of ['mythic', 'epic', 'rare', 'common']) {
    const pool = ranked.filter((item) => item.rarity === rarity);
    for (const item of pool) {
      if (picked.length >= 6) break;
      if (!seenCats.has(item.category)) {
        picked.push(item);
        usedIds.add(item.id);
        seenCats.add(item.category);
      }
    }
    for (const item of pool) {
      if (picked.length >= 6) break;
      if (!usedIds.has(item.id)) {
        picked.push(item);
        usedIds.add(item.id);
      }
    }
  }
  for (const id of FOUNDATIONAL_IDS) {
    if (picked.length >= 6) break;
    const item = byId.get(id);
    if (item && !usedIds.has(id)) {
      picked.push(item);
      usedIds.add(id);
    }
  }
  return picked.slice(0, 6);
}

/** Localized titles, goals, filter labels and rarity labels for the 37 badges. */
export function achievementWords(t) {
  return {
    badges: {
      ignition: { title: t('Ignition', '点火'), goal: t('10M in one day', '单日 1000 万') },
      surge: { title: t('Surge', '破亿爆发'), goal: t('100M in one day', '单日 1 亿') },
      giga_day: { title: t('Giga-Day', '十亿闪电'), goal: t('1B in one day', '单日 10 亿') },
      ten_b_day: { title: t('10B Day', '百亿核爆'), goal: t('10B in one day', '单日 100 亿') },
      overdrive: { title: t('Overdrive', '极速超频'), goal: t('50B in one day', '单日 500 亿') },
      weekend_burner: { title: t('Weekend Burner', '周末不熄火'), goal: t('Sat & Sun ≥100M same weekend', '同周末周六日均 ≥1 亿') },
      week_100m: { title: t('Weekly 100M', '周亿俱乐部'), goal: t('100M in a calendar week', '单周 1 亿') },
      week_1b: { title: t('Weekly 1B', '周十亿战车'), goal: t('1B in a calendar week', '单周 10 亿') },
      week_10b: { title: t('Weekly 10B', '周百亿引擎'), goal: t('10B in a calendar week', '单周 100 亿') },
      week_100b: { title: t('Weekly 100B', '周千亿反应堆'), goal: t('100B in a calendar week', '单周 1000 亿') },
      perfect_week: { title: t('Perfect Week', '满勤一周'), goal: t('Active all 7 days of a week', '单周 7 天全勤') },
      double_up_week: { title: t('Double-Up', '翻倍提速'), goal: t('Week ≥2× previous & ≥500M', '单周 ≥ 上周 2 倍且 ≥5 亿') },
      streak_100m_7d: { title: t('100M × 7d', '亿级七连'), goal: t('7 consecutive days ≥100M', '连续 7 天每日 ≥1 亿') },
      streak_1b_3d: { title: t('1B × 3d', '十亿三连'), goal: t('3 consecutive days ≥1B', '连续 3 天每日 ≥10 亿') },
      streak_1b_5d: { title: t('1B × 5d', '十亿五连'), goal: t('5 consecutive days ≥1B', '连续 5 天每日 ≥10 亿') },
      streak_10b_3d: { title: t('10B × 3d', '百亿三连'), goal: t('3 consecutive days ≥10B', '连续 3 天每日 ≥100 亿') },
      momentum: { title: t('Momentum', '持续燃烧'), goal: t('7 consecutive days', '连续 7 天') },
      fortnight: { title: t('Fortnight', '半月长燃'), goal: t('14 consecutive days', '连续 14 天') },
      iron_month: { title: t('Iron Month', '满月铁人'), goal: t('30 consecutive days', '连续 30 天') },
      century_flame: { title: t('Century Flame', '百日不灭'), goal: t('100 consecutive days', '连续 100 天') },
      comeback: { title: t('Comeback', '绝地回归'), goal: t('≥3 inactive days then ≥1B day', '休整 ≥3 天后单日 ≥10 亿') },
      titan: { title: t('Titan', '百亿泰坦'), goal: t('10B tokens', '累计 100 亿') },
      pulsar: { title: t('Pulsar', '五百亿脉冲'), goal: t('50B tokens', '累计 500 亿') },
      supernova: { title: t('Supernova', '千亿超新星'), goal: t('100B tokens', '累计 1000 亿') },
      quasar: { title: t('Quasar', '五千亿类星体'), goal: t('500B tokens', '累计 5000 亿') },
      singularity: { title: t('Singularity', '万亿奇点'), goal: t('1T tokens', '累计 1 万亿') },
      polyglot: { title: t('Polyglot', '多面手'), goal: t('3 named models', '3 个已识别模型') },
      collector: { title: t('Collector', '模型收藏家'), goal: t('6 named models', '6 个已识别模型') },
      orbit: { title: t('Orbit', '多轨并行'), goal: t('3 tools', '3 种工具') },
      fleet_admiral: { title: t('Fleet Admiral', '全栈舰队'), goal: t('5 tools', '5 种工具') },
      cache_wizard: { title: t('Cache Wizard', '缓存魔术师'), goal: t('≥90% cache hit & ≥100M', '缓存命中 ≥90% 且 ≥1 亿') },
      cache_god: { title: t('Cache God', '缓存之神'), goal: t('≥97% cache hit & ≥$1K saved', '缓存命中 ≥97% 且净省 ≥$1K') },
      value_1k: { title: t('$1K Value', '千刀俱乐部'), goal: t('$1,000 API equivalent', 'API 等价 ≥$1,000') },
      value_10k: { title: t('$10K Whale', '万刀巨鲸'), goal: t('$10,000 API equivalent', 'API 等价 ≥$10,000') },
      deep_thinker: { title: t('Deep Thinker', '深度思考者'), goal: t('10M reasoning tokens', '推理 Token ≥1000 万') },
      output_forge: { title: t('Output Forge', '输出机器'), goal: t('50M output tokens', '输出 Token ≥5000 万') },
      dual_wield: { title: t('Dual-Wield', '双刀流'), goal: t('Top 2 tools each ≥30% (≥10M)', '前两大工具各 ≥30%（≥1000 万）') },
    },
    filters: {
      all: t('All', '全部'),
      unlocked: t('Unlocked', '已解锁'),
      daily: t('Daily', '单日'),
      weekly: t('Weekly', '周度'),
      streaks: t('Streaks', '连击'),
      milestones: t('Milestones', '里程碑'),
      efficiency: t('Efficiency', '效率'),
    },
    rarities: {
      common: t('Common', '普通'),
      rare: t('Rare', '稀有'),
      epic: t('Epic', '史诗'),
      mythic: t('Mythic', '神话'),
    },
    emptyUnlocked: t('No badges unlocked in this view yet.', '当前筛选下暂未解锁徽章。'),
    allTime: t('All-time', '累计'),
  };
}

// Personal milestones only. Never sent to the community service.
export function awards(rows = [], period = '', options = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const historyRows = Array.isArray(options.allRows) ? options.allRows : safeRows;
  const inPeriod = (date) => {
    if (!period || period === 'all') return true;
    if (typeof period === 'string') return date.startsWith(period);
    return date >= period.start && date <= period.end;
  };

  // Period rows sorted chronologically so first-crossing earned dates are deterministic.
  const periodRows = safeRows
    .filter((row) => row && row.total > 0 && Number.isFinite(isoDateMs(row.date)) && inPeriod(row.date))
    .sort((a, b) => a.date.localeCompare(b.date));

  const { map: periodDayMap, sorted: periodDaysSorted } = aggregateDays(periodRows);
  const { map: allDayMap, sorted: allDaysSorted } = aggregateDays(historyRows);

  let total = 0;
  let known = 0;
  let cacheTotal = 0;
  let outputTotal = 0;
  let reasoningTotal = 0;
  let pricedTokens = 0;
  let apiValue = 0;
  let netCacheSavings = 0;
  let netCacheSavingsValid = true;
  const sources = new Set();
  const models = new Set();
  const bySource = new Map();

  let polyglotDate = null;
  let collectorDate = null;
  let orbitDate = null;
  let fleetAdmiralDate = null;
  let value1kDate = null;
  let value10kDate = null;
  let deepThinkerDate = null;
  let outputForgeDate = null;

  for (const row of periodRows) {
    total += row.total;
    if (row.source) {
      sources.add(row.source);
      bySource.set(row.source, (bySource.get(row.source) || 0) + row.total);
      if (sources.size >= 3 && !orbitDate) orbitDate = row.date;
      if (sources.size >= 5 && !fleetAdmiralDate) fleetAdmiralDate = row.date;
    }
    if (row.model && row.model !== 'other') {
      models.add(row.model);
      if (models.size >= 3 && !polyglotDate) polyglotDate = row.date;
      if (models.size >= 6 && !collectorDate) collectorDate = row.date;
    }
    if (row.cache != null && row.output != null) {
      known += row.total;
      cacheTotal += row.cache;
      outputTotal += row.output;
      if (outputTotal >= 5e7 && !outputForgeDate) outputForgeDate = row.date;
      const priced = priceRow({
        model: row.model,
        total: row.total,
        cache: row.cache,
        output: row.output,
        write: row.write ?? 0,
      });
      if (priced) {
        pricedTokens += row.total;
        apiValue += priced.costUsd;
        if (apiValue >= 1000 && !value1kDate) value1kDate = row.date;
        if (apiValue >= 10000 && !value10kDate) value10kDate = row.date;
        if (priced.netCacheSavingsUsd === null) netCacheSavingsValid = false;
        else netCacheSavings += priced.netCacheSavingsUsd;
      }
    }
    if (row.reasoning != null && row.reasoning > 0) {
      reasoningTotal += row.reasoning;
      if (reasoningTotal >= 1e7 && !deepThinkerDate) deepThinkerDate = row.date;
    }
  }

  // Period daily metrics (longest period run, peak day, daily threshold dates).
  let prevPeriodMs = NaN;
  let periodRun = 0;
  let longest = 0;
  let peakDay = 0;
  let ignitionDate = null;
  let surgeDate = null;
  let gigaDayDate = null;
  let tenBDayDate = null;
  let overdriveDate = null;
  for (const [date, count, ms] of periodDaysSorted) {
    periodRun = ms - prevPeriodMs === DAY ? periodRun + 1 : 1;
    if (periodRun > longest) longest = periodRun;
    if (count > peakDay) peakDay = count;
    if (count >= 1e7 && !ignitionDate) ignitionDate = date;
    if (count >= 1e8 && !surgeDate) surgeDate = date;
    if (count >= 1e9 && !gigaDayDate) gigaDayDate = date;
    if (count >= 1e10 && !tenBDayDate) tenBDayDate = date;
    if (count >= 5e10 && !overdriveDate) overdriveDate = date;
    prevPeriodMs = ms;
  }

  // Weekend Burner: Sat & Sun of same weekend both >=100M (allowing Sat/Sun across period boundary).
  const candidateSaturdays = new Set();
  for (const [date, , ms] of periodDaysSorted) {
    const dow = new Date(ms).getUTCDay();
    if (dow === 6) candidateSaturdays.add(date);
    else if (dow === 0) candidateSaturdays.add(formatUtcDay(ms - DAY));
  }
  let bestWeekendCapped = 0;
  let weekendEarned = false;
  let weekendDate = null;
  for (const satDate of [...candidateSaturdays].sort()) {
    const satMs = Date.parse(satDate + 'T00:00:00Z');
    const sunDate = formatUtcDay(satMs + DAY);
    const sat = allDayMap.get(satDate) || 0;
    const sun = allDayMap.get(sunDate) || 0;
    const capped = Math.min(sat, 1e8) + Math.min(sun, 1e8);
    if (capped > bestWeekendCapped) bestWeekendCapped = capped;
    if (sat >= 1e8 && sun >= 1e8) {
      weekendEarned = true;
      if (!weekendDate) weekendDate = sunDate;
    }
  }

  // Full history metrics: lifetime total, consistency runs, comeback, ISO Mon-Sun weeks, threshold streaks.
  let lifetimeTotal = 0;
  let prevAllMs = NaN;
  let allRun = 0;
  let longestAll = 0;
  let momentumDate = null;
  let fortnightDate = null;
  let ironMonthDate = null;
  let centuryFlameDate = null;
  let comebackEarned = false;
  let comebackDate = null;
  let comebackBest = 0;
  let titanDate = null;
  let pulsarDate = null;
  let supernovaDate = null;
  let quasarDate = null;
  let singularityDate = null;

  const weeks = new Map();
  for (const [date, count, ms] of allDaysSorted) {
    lifetimeTotal += count;
    if (lifetimeTotal >= 1e10 && !titanDate) titanDate = date;
    if (lifetimeTotal >= 5e10 && !pulsarDate) pulsarDate = date;
    if (lifetimeTotal >= 1e11 && !supernovaDate) supernovaDate = date;
    if (lifetimeTotal >= 5e11 && !quasarDate) quasarDate = date;
    if (lifetimeTotal >= 1e12 && !singularityDate) singularityDate = date;

    if (Number.isFinite(prevAllMs)) {
      const gapDays = Math.round((ms - prevAllMs) / DAY) - 1;
      if (gapDays >= 3) {
        if (count > comebackBest) comebackBest = count;
        if (count >= 1e9) {
          comebackEarned = true;
          if (!comebackDate) comebackDate = date;
        }
      }
    }
    allRun = ms - prevAllMs === DAY ? allRun + 1 : 1;
    if (allRun > longestAll) longestAll = allRun;
    if (allRun >= 7 && !momentumDate) momentumDate = date;
    if (allRun >= 14 && !fortnightDate) fortnightDate = date;
    if (allRun >= 30 && !ironMonthDate) ironMonthDate = date;
    if (allRun >= 100 && !centuryFlameDate) centuryFlameDate = date;
    prevAllMs = ms;

    const monday = isoWeekMonday(ms);
    let bucket = weeks.get(monday);
    if (!bucket) {
      bucket = { monday, mondayMs: Date.parse(monday + 'T00:00:00Z'), total: 0, entries: [] };
      weeks.set(monday, bucket);
    }
    bucket.total += count;
    bucket.entries.push([date, count]);
  }

  let peakWeek = 0;
  let bestWeekDays = 0;
  let week100mDate = null;
  let week1bDate = null;
  let week10bDate = null;
  let week100bDate = null;
  let perfectWeekDate = null;
  let doubleUpEarned = false;
  let doubleUpDate = null;
  let bestDoubleUpRatio = 0;

  for (const monday of [...weeks.keys()].sort()) {
    const w = weeks.get(monday);
    if (w.total > peakWeek) peakWeek = w.total;
    if (w.entries.length > bestWeekDays) bestWeekDays = w.entries.length;
    if (w.entries.length === 7 && !perfectWeekDate) perfectWeekDate = w.entries[6][0];
    let running = 0;
    for (const [date, count] of w.entries) {
      running += count;
      if (running >= 1e8 && !week100mDate) week100mDate = date;
      if (running >= 1e9 && !week1bDate) week1bDate = date;
      if (running >= 1e10 && !week10bDate) week10bDate = date;
      if (running >= 1e11 && !week100bDate) week100bDate = date;
    }
    const prevMonday = formatUtcDay(w.mondayMs - 7 * DAY);
    const prevWeek = weeks.get(prevMonday);
    if (prevWeek && prevWeek.total > 0) {
      const needed = Math.max(2 * prevWeek.total, 5e8);
      const ratio = clamp(w.total / needed);
      if (ratio > bestDoubleUpRatio) bestDoubleUpRatio = ratio;
      if (w.total >= needed) {
        doubleUpEarned = true;
        if (!doubleUpDate) {
          let sum = 0;
          for (const [date, count] of w.entries) {
            sum += count;
            if (sum >= needed) {
              doubleUpDate = date;
              break;
            }
          }
        }
      }
    }
  }

  // Threshold Streaks (computed across full history).
  const s100m7d = thresholdStreak(allDaysSorted, 1e8, 7);
  const s1b3d = thresholdStreak(allDaysSorted, 1e9, 3);
  const s1b5d = thresholdStreak(allDaysSorted, 1e9, 5);
  const s10b3d = thresholdStreak(allDaysSorted, 1e10, 3);

  // Efficiency & ROI derived ratios.
  const promptTotal = Math.max(0, known - outputTotal);
  const cacheHitRate = promptTotal > 0 ? cacheTotal / promptTotal : 0;
  const lastPeriodDate = periodDaysSorted.at(-1)?.[0] ?? null;

  const cacheWizardEarned = known >= 1e8 && promptTotal > 0 && cacheHitRate >= 0.9;
  const cacheWizardProgress = cacheWizardEarned
    ? 1
    : Math.min(0.99, (clamp(known / 1e8) + clamp(cacheHitRate / 0.9)) / 2);

  const hasPricedSavings = pricedTokens > 0 && netCacheSavingsValid;
  const cacheGodSavingCurrent = hasPricedSavings ? Math.max(0, netCacheSavings) : cacheTotal;
  const cacheGodSavingTarget = hasPricedSavings ? 1000 : 1e9;
  const cacheGodEarned = promptTotal > 0 && cacheHitRate >= 0.97 && cacheGodSavingCurrent >= cacheGodSavingTarget;
  const cacheGodProgress = cacheGodEarned
    ? 1
    : Math.min(0.99, (clamp(cacheHitRate / 0.97) + clamp(cacheGodSavingCurrent / cacheGodSavingTarget)) / 2);

  const sortedSources = [...bySource.values()].sort((a, b) => b - a);
  const secondShare = total > 0 && sortedSources.length >= 2 ? sortedSources[1] / total : 0;
  const dualWieldEarned = total >= 1e7 && secondShare >= 0.3;
  const dualWieldProgress = dualWieldEarned
    ? 1
    : Math.min(0.99, (clamp(total / 1e7) + clamp(secondShare / 0.3)) / 2);

  const mk = (id, category, rarity, symbol, sfSymbol, title, goal, earned, progress, current, target, earnedDate) => ({
    id,
    category,
    rarity,
    symbol,
    sfSymbol,
    title,
    goal,
    earned,
    progress: earned ? 1 : clamp(progress),
    current,
    target,
    earnedDate: earned ? earnedDate : null,
  });

  const list = [
    // Daily (6)
    mk('ignition', 'daily', 'common', '✦', 'sparkles', 'Ignition', '10M in one day', peakDay >= 1e7, peakDay / 1e7, peakDay, 1e7, ignitionDate),
    mk('surge', 'daily', 'common', '↗', 'bolt.fill', 'Surge', '100M in one day', peakDay >= 1e8, peakDay / 1e8, peakDay, 1e8, surgeDate),
    mk('giga_day', 'daily', 'rare', 'ϟ', 'bolt.circle.fill', 'Giga-Day', '1B in one day', peakDay >= 1e9, peakDay / 1e9, peakDay, 1e9, gigaDayDate),
    mk('ten_b_day', 'daily', 'epic', '☢', 'sun.max.fill', '10B Day', '10B in one day', peakDay >= 1e10, peakDay / 1e10, peakDay, 1e10, tenBDayDate),
    mk('overdrive', 'daily', 'mythic', '☄', 'flame.circle.fill', 'Overdrive', '50B in one day', peakDay >= 5e10, peakDay / 5e10, peakDay, 5e10, overdriveDate),
    mk('weekend_burner', 'daily', 'rare', '◐', 'moon.stars.fill', 'Weekend Burner', 'Sat & Sun ≥100M same weekend', weekendEarned, bestWeekendCapped / 2e8, bestWeekendCapped, 2e8, weekendDate),

    // Weekly (6, ISO Mon–Sun)
    mk('week_100m', 'weekly', 'common', '◈', 'calendar.badge.plus', 'Weekly 100M', '100M in a calendar week', peakWeek >= 1e8, peakWeek / 1e8, peakWeek, 1e8, week100mDate),
    mk('week_1b', 'weekly', 'rare', '❖', 'gauge.with.needle.fill', 'Weekly 1B', '1B in a calendar week', peakWeek >= 1e9, peakWeek / 1e9, peakWeek, 1e9, week1bDate),
    mk('week_10b', 'weekly', 'epic', '⬡', 'bolt.shield.fill', 'Weekly 10B', '10B in a calendar week', peakWeek >= 1e10, peakWeek / 1e10, peakWeek, 1e10, week10bDate),
    mk('week_100b', 'weekly', 'mythic', '❂', 'atom', 'Weekly 100B', '100B in a calendar week', peakWeek >= 1e11, peakWeek / 1e11, peakWeek, 1e11, week100bDate),
    mk('perfect_week', 'weekly', 'rare', '★', 'checkmark.seal.fill', 'Perfect Week', 'Active all 7 days of a week', bestWeekDays >= 7, bestWeekDays / 7, bestWeekDays, 7, perfectWeekDate),
    mk('double_up_week', 'weekly', 'rare', '⇪', 'arrow.up.right.circle.fill', 'Double-Up', 'Week ≥2× previous & ≥500M', doubleUpEarned, bestDoubleUpRatio, Math.round(bestDoubleUpRatio * 100), 100, doubleUpDate),

    // Threshold Streaks (4)
    mk('streak_100m_7d', 'streaks', 'epic', '✧', 'flame.fill', '100M × 7d', '7 consecutive days ≥100M', s100m7d.earned, s100m7d.progress, s100m7d.current, 7, s100m7d.earnedDate),
    mk('streak_1b_3d', 'streaks', 'rare', '▲', 'bolt.horizontal.fill', '1B × 3d', '3 consecutive days ≥1B', s1b3d.earned, s1b3d.progress, s1b3d.current, 3, s1b3d.earnedDate),
    mk('streak_1b_5d', 'streaks', 'epic', '✦', 'bolt.heart.fill', '1B × 5d', '5 consecutive days ≥1B', s1b5d.earned, s1b5d.progress, s1b5d.current, 5, s1b5d.earnedDate),
    mk('streak_10b_3d', 'streaks', 'mythic', '✵', 'burst.fill', '10B × 3d', '3 consecutive days ≥10B', s10b3d.earned, s10b3d.progress, s10b3d.current, 3, s10b3d.earnedDate),

    // Consistency & Rhythm (5)
    mk('momentum', 'consistency', 'common', '✷', 'flame', 'Momentum', '7 consecutive days', longestAll >= 7, longestAll / 7, longestAll, 7, momentumDate),
    mk('fortnight', 'consistency', 'rare', '✹', 'calendar', 'Fortnight', '14 consecutive days', longestAll >= 14, longestAll / 14, longestAll, 14, fortnightDate),
    mk('iron_month', 'consistency', 'epic', '◉', 'shield.lefthalf.filled', 'Iron Month', '30 consecutive days', longestAll >= 30, longestAll / 30, longestAll, 30, ironMonthDate),
    mk('century_flame', 'consistency', 'mythic', '☀', 'sun.horizon.fill', 'Century Flame', '100 consecutive days', longestAll >= 100, longestAll / 100, longestAll, 100, centuryFlameDate),
    mk('comeback', 'consistency', 'rare', '↺', 'arrow.counterclockwise.circle.fill', 'Comeback', '≥3 inactive days then ≥1B day', comebackEarned, comebackBest / 1e9, comebackBest, 1e9, comebackDate),

    // Period & Lifetime Milestones (5)
    mk('titan', 'milestones', 'rare', '♛', 'crown.fill', 'Titan', '10B tokens', lifetimeTotal >= 1e10, lifetimeTotal / 1e10, lifetimeTotal, 1e10, titanDate),
    mk('pulsar', 'milestones', 'epic', '✦', 'waveform.path.ecg', 'Pulsar', '50B tokens', lifetimeTotal >= 5e10, lifetimeTotal / 5e10, lifetimeTotal, 5e10, pulsarDate),
    mk('supernova', 'milestones', 'epic', '✴', 'rays', 'Supernova', '100B tokens', lifetimeTotal >= 1e11, lifetimeTotal / 1e11, lifetimeTotal, 1e11, supernovaDate),
    mk('quasar', 'milestones', 'mythic', '◈', 'hurricane', 'Quasar', '500B tokens', lifetimeTotal >= 5e11, lifetimeTotal / 5e11, lifetimeTotal, 5e11, quasarDate),
    mk('singularity', 'milestones', 'mythic', '◎', 'circle.circle.fill', 'Singularity', '1T tokens', lifetimeTotal >= 1e12, lifetimeTotal / 1e12, lifetimeTotal, 1e12, singularityDate),

    // Efficiency, ROI & Craft (11)
    mk('polyglot', 'efficiency', 'common', '◈', 'square.stack.3d.up.fill', 'Polyglot', '3 named models', models.size >= 3, models.size / 3, models.size, 3, polyglotDate),
    mk('collector', 'efficiency', 'rare', '❖', 'books.vertical.fill', 'Collector', '6 named models', models.size >= 6, models.size / 6, models.size, 6, collectorDate),
    mk('orbit', 'efficiency', 'common', '◎', 'circle.hexagongrid.fill', 'Orbit', '3 tools', sources.size >= 3, sources.size / 3, sources.size, 3, orbitDate),
    mk('fleet_admiral', 'efficiency', 'epic', '⬡', 'square.grid.3x3.fill', 'Fleet Admiral', '5 tools', sources.size >= 5, sources.size / 5, sources.size, 5, fleetAdmiralDate),
    mk('cache_wizard', 'efficiency', 'rare', '♻', 'wand.and.stars', 'Cache Wizard', '≥90% cache hit & ≥100M', cacheWizardEarned, cacheWizardProgress, Math.round(cacheHitRate * 1000) / 10, 90, lastPeriodDate),
    mk('cache_god', 'efficiency', 'mythic', '✧', 'crown', 'Cache God', '≥97% cache hit & ≥$1K saved', cacheGodEarned, cacheGodProgress, cacheGodSavingCurrent, cacheGodSavingTarget, lastPeriodDate),
    mk('value_1k', 'efficiency', 'rare', '$', 'banknote.fill', '$1K Value', '$1,000 API equivalent', apiValue >= 1000, apiValue / 1000, apiValue, 1000, value1kDate),
    mk('value_10k', 'efficiency', 'mythic', '◆', 'diamond.fill', '$10K Whale', '$10,000 API equivalent', apiValue >= 10000, apiValue / 10000, apiValue, 10000, value10kDate),
    mk('deep_thinker', 'efficiency', 'rare', '◐', 'brain.head.profile', 'Deep Thinker', '10M reasoning tokens', reasoningTotal >= 1e7, reasoningTotal / 1e7, reasoningTotal, 1e7, deepThinkerDate),
    mk('output_forge', 'efficiency', 'epic', '⚒', 'hammer.fill', 'Output Forge', '50M output tokens', outputTotal >= 5e7, outputTotal / 5e7, outputTotal, 5e7, outputForgeDate),
    mk('dual_wield', 'efficiency', 'rare', '⚔', 'arrow.triangle.branch', 'Dual-Wield', 'Top 2 tools each ≥30% (≥10M)', dualWieldEarned, dualWieldProgress, Math.round(secondShare * 1000) / 10, 30, lastPeriodDate),
  ];

  const level = total ? tiers.indexOf(tierOf(total)) + 1 : 0;
  const lifetimeLevel = lifetimeTotal ? tiers.indexOf(tierOf(lifetimeTotal)) + 1 : 0;
  const showcase = pickShowcase(list);
  const unlockedCount = list.filter((item) => item.earned).length;

  return {
    level,
    multiplier: singularityMultiplier(total),
    next: tiers[level],
    longest,
    longestAll,
    periodTotal: total,
    lifetimeTotal,
    lifetimeLevel,
    lifetimeMultiplier: singularityMultiplier(lifetimeTotal),
    lifetimeNext: tiers[lifetimeLevel],
    days: [...periodDayMap].sort(([a], [b]) => a.localeCompare(b)),
    achievements: list,
    showcase,
    unlockedCount,
    totalCount: list.length,
    // Legacy 6-slot [symbol, earned] projection for backward compatibility.
    badges: showcase.map((item) => [item.symbol, item.earned]),
  };
}

/** Shows the cosmic tier header, filter pills, and 37 achievements in `t` from translator(). */
export function showAwards(el, a, total, t) {
  el.replaceChildren();
  if (!total) return;
  el.dataset.level = String(a.level);
  const words = cardWords(t);
  const text = achievementWords(t);
  const tierName = formatTierLabel(words.tiers[a.level - 1], total);

  const head = document.createElement('div');
  head.className = 'awards-head';
  const topRow = document.createElement('div');
  topRow.className = 'awards-top';
  const title = document.createElement('strong');
  title.textContent = 'LV ' + a.level + '  /  ' + tierName.toUpperCase();
  const counter = document.createElement('span');
  counter.className = 'awards-count';
  counter.textContent = a.unlockedCount + ' / ' + a.totalCount;
  topRow.append(title, counter);

  const hint = document.createElement('small');
  hint.className = 'awards-hint';
  hint.textContent = a.next
    ? t('# to %', '距%还差 #').replace('#', (a.next.from - total).toLocaleString('en-US')).replace('%', words.tiers[a.level])
    : a.multiplier !== null
      ? formatTierLabel(words.tiers[a.level - 1], total)
      : t('Highest level', '最高等级');
  head.append(topRow, hint);

  if (a.lifetimeTotal > total && a.lifetimeLevel > 0) {
    const life = document.createElement('small');
    life.className = 'awards-lifetime';
    const lifeTier = formatTierLabel(words.tiers[a.lifetimeLevel - 1], a.lifetimeTotal);
    life.textContent = text.allTime + ' ' + compact(a.lifetimeTotal) + ' · LV ' + a.lifetimeLevel + ' ' + lifeTier;
    head.append(life);
  }

  // Tier progress bar.
  const bar = document.createElement('div');
  bar.className = 'awards-tier-bar';
  bar.setAttribute('aria-hidden', 'true');
  const fill = document.createElement('span');
  const tierStart = tiers[a.level - 1]?.from ?? 1;
  const tierPct = a.next ? clamp((total - tierStart) / Math.max(1, a.next.from - tierStart)) : 1;
  fill.style.width = Math.max(4, Math.round(tierPct * 100)) + '%';
  bar.append(fill);
  head.append(bar);
  el.append(head);

  // Category filter pills.
  let active = CATEGORY_FILTERS.includes(el.dataset.filter) ? el.dataset.filter : 'all';
  const filters = document.createElement('div');
  filters.className = 'awards-filters';
  filters.setAttribute('role', 'group');
  const grid = document.createElement('div');
  grid.className = 'awards-grid';

  function renderGrid() {
    el.dataset.filter = active;
    for (const btn of filters.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.filter === active));
    }
    grid.replaceChildren();
    const visible = a.achievements.filter((item) => matchesFilter(item, active));
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'awards-empty';
      empty.textContent = text.emptyUnlocked;
      grid.append(empty);
      return;
    }
    for (const item of visible) {
      const info = text.badges[item.id] ?? { title: item.title, goal: item.goal };
      const cell = document.createElement('div');
      cell.className = 'award-card ' + (item.earned ? 'earned' : 'locked');
      cell.dataset.rarity = item.rarity;
      cell.setAttribute('role', 'img');
      const pct = Math.floor(item.progress * 100);
      cell.setAttribute(
        'aria-label',
        info.title + ' · ' + text.rarities[item.rarity] + ' · '
        + (item.earned ? t('earned', '已获得') : t('locked', '未解锁') + ' ' + pct + '%')
        + ' · ' + info.goal,
      );
      const row = document.createElement('div');
      row.className = 'award-title-row';
      const label = document.createElement('span');
      label.className = 'award-name';
      label.textContent = (item.earned ? item.symbol : '○') + ' ' + info.title;
      const dot = document.createElement('span');
      dot.className = 'award-rarity-dot';
      dot.title = text.rarities[item.rarity];
      row.append(label, dot);

      const detail = document.createElement('small');
      detail.textContent = info.goal;
      cell.append(row, detail);

      if (item.earned && item.earnedDate) {
        const meta = document.createElement('small');
        meta.className = 'award-date';
        meta.textContent = item.earnedDate;
        cell.append(meta);
      } else if (!item.earned) {
        const track = document.createElement('div');
        track.className = 'award-progress';
        const meter = document.createElement('span');
        meter.style.width = Math.round(item.progress * 100) + '%';
        track.append(meter);
        const pctEl = document.createElement('small');
        pctEl.className = 'award-pct';
        pctEl.textContent = pct + '%';
        const foot = document.createElement('div');
        foot.className = 'award-progress-row';
        foot.append(track, pctEl);
        cell.append(foot);
      }
      grid.append(cell);
    }
  }

  for (const key of CATEGORY_FILTERS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.filter = key;
    btn.textContent = text.filters[key];
    btn.onclick = () => {
      active = key;
      renderGrid();
    };
    filters.append(btn);
  }

  el.append(filters, grid);
  renderGrid();
}
