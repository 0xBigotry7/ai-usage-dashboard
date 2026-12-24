import { cardWords, tierOf, tiers } from './card.mjs';

// Personal milestones only. Never sent to the community service.
export function awards(rows, period) {
  const sources = new Set(), models = new Set(), days = new Map();
  let total = 0;
  for (const { date, source, model, total: count } of rows) {
    if (!date.startsWith(period) || !count) continue;
    total += count;
    sources.add(source);
    if (model !== 'other') models.add(model);
    days.set(date, (days.get(date) || 0) + count);
  }
  let previous, run = 0, longest = 0, peak = 0;
  for (const date of [...days.keys()].sort()) {
    const ms = Date.parse(date);
    run = ms - previous === 86400000 ? run + 1 : 1;
    longest = Math.max(longest, run);
    peak = Math.max(peak, days.get(date));
    previous = ms;
  }
  const level = total ? tiers.indexOf(tierOf(total)) + 1 : 0;
  return {
    level, longest, days: [...days].sort(([a], [b]) => a.localeCompare(b)),
    next: tiers[level],
    // Symbol and whether it is earned, in the order of the names and goals that showAwards() gives them.
    badges: [
      ['✦', total >= 1e6],
      ['◈', models.size >= 3],
      ['◎', sources.size >= 3],
      ['↗', peak >= 1e8],
      ['✷', longest >= 7],
      ['♛', total >= 1e10],
    ],
  };
}

/** Shows the level and the six badges, in the words of `t` from translator(). */
export function showAwards(el, a, total, t) {
  el.replaceChildren();
  if (!total) return;
  el.dataset.level = a.level;
  const words = cardWords(t);
  const goals = t(['1M tokens', '3 named models', '3 tools', '100M in one day', '7 consecutive days', '10B tokens'],
    ['累计 100 万', '3 个已识别模型', '3 种工具', '单日 1 亿', '连续 7 天', '累计 100 亿']);
  const title = document.createElement('strong');
  title.textContent = 'LV ' + a.level + '  /  ' + words.tiers[a.level - 1].toUpperCase();
  const hint = document.createElement('small');
  hint.textContent = a.next
    ? t('# to %', '距%还差 #').replace('#', (a.next.from - total).toLocaleString('en-US')).replace('%', words.tiers[a.level])
    : t('Highest level', '最高等级');
  el.append(title, hint);
  for (const [i, [symbol, earned]] of a.badges.entries()) {
    const cell = document.createElement('div');
    cell.className = earned ? 'earned' : 'locked';
    cell.setAttribute('role', 'img');
    cell.setAttribute('aria-label', words.badges[i] + ' · ' + (earned ? t('earned', '已获得') : t('locked', '未解锁')) + ' · ' + goals[i]);
    const detail = document.createElement('small');
    detail.textContent = goals[i];
    cell.append((earned ? symbol : '○') + ' ' + words.badges[i], detail);
    el.append(cell);
  }
}
