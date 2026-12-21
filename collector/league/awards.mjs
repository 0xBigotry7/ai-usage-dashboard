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
  const level = total >= 1e9 ? 3 : total >= 1e8 ? 2 : total ? 1 : 0;
  return {
    level, theme: [2, 2, 0, 1][level],
    name: ['Unranked','Ice','Aurora','Solar'][level],
    next: [1, 1e8, 1e9, 0][level],
    badges: [
      ['✦', 'Ignition', '1M tokens', total >= 1e6],
      ['◈', 'Polyglot', '3 named models', models.size >= 3],
      ['◎', 'Orbit', '3 sources', sources.size >= 3],
      ['↗', 'Surge', '100M in a day', peak >= 1e8],
      ['✷', 'Momentum', '7 consecutive days', longest >= 7],
      ['♛', 'Titan', '10B tokens', total >= 1e10],
    ],
  };
}

export function showAwards(el, a, total) {
  el.replaceChildren();
  if (!total) return;
  el.dataset.level = a.level;
  const title = document.createElement('strong');
  title.textContent = 'LV ' + a.level + '  /  ' + a.name.toUpperCase();
  const hint = document.createElement('small');
  hint.textContent = a.next ? (a.next - total).toLocaleString('en-US') + ' to ' + (a.level === 1 ? 'Aurora' : 'Solar') : 'Highest level';
  el.append(title, hint);
  for (const [symbol, name, goal, earned] of a.badges) {
    const cell = document.createElement('div');
    cell.className = earned ? 'earned' : 'locked';
    cell.setAttribute('aria-label', name + (earned ? ' earned' : ' locked') + ' · ' + goal);
    const detail = document.createElement('small');
    detail.textContent = goal;
    cell.append((earned ? symbol : '○') + ' ' + name, detail);
    el.append(cell);
  }
}
