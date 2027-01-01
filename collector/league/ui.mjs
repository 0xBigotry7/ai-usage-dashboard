import { API, currentAddress, identityKey, storedAddress, withdrawAll } from './addresses.mjs';
import { challenge } from './challenge.mjs';
import { setupTokscale } from './tokscale-view.mjs';
import { achievementWords, awards, showAwards } from './awards.mjs';
import { sourcePicker } from './source-picker.mjs';
import { compact, boardSources as labels, merge, pieces, summarize, submission, periods, rates } from './stats.mjs';
import { cardWords, drawCard, valueNote } from './card.mjs';
import { median, titlesOf, titleWords, unread, withImports } from './titles.mjs';
import { canCopy, canShare, copyPicture, savePicture, sharePicture } from './share.mjs';
import { chosenLanguage, languageMenu, pickLanguage, single, translator, written } from './atlas/language.mjs';
const $ = (id) => document.getElementById(id);
const put = (id, value) => {
  $(id).textContent = written(value);
  // The League view covers the report and its notice, so it repeats it.
  if (id === 'notice') $('viewNotice').textContent = $(id).textContent;
};
const THEME_KEY = 'league-theme';
const VALID_THEMES = new Set(['light', 'dark']);
function currentTheme() {
  const attr = document.documentElement.dataset.theme;
  if (VALID_THEMES.has(attr)) return attr;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
function syncThemeToggle() {
  const toggle = $('themeToggle');
  if (!toggle) return;
  const light = currentTheme() === 'light';
  toggle.textContent = light ? '☾' : '☀';
  toggle.setAttribute('aria-pressed', String(light));
}
function applyTheme(next, persist = false) {
  if (VALID_THEMES.has(next)) {
    document.documentElement.dataset.theme = next;
    if (persist) {
      try { localStorage.setItem(THEME_KEY, next); } catch { /* private browsing */ }
    }
  } else if (next === 'system' || next == null || next === '') {
    delete document.documentElement.dataset.theme;
    if (persist) {
      try { localStorage.removeItem(THEME_KEY); } catch { /* private browsing */ }
    }
  }
  syncThemeToggle();
  if (!$('explorer').hidden) {
    try { $('leagueView').contentWindow?.atlasSetTheme?.(currentTheme()); } catch { /* frame navigating */ }
  }
}
try {
  const savedTheme = localStorage.getItem(THEME_KEY);
  if (VALID_THEMES.has(savedTheme)) document.documentElement.dataset.theme = savedTheme;
} catch { /* private browsing */ }
syncThemeToggle();
if ($('themeToggle')) {
  $('themeToggle').onclick = () => applyTheme(currentTheme() === 'light' ? 'dark' : 'light', true);
}
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
  if (!VALID_THEMES.has(document.documentElement.dataset.theme)) {
    syncThemeToggle();
    if (!$('explorer').hidden) {
      try { $('leagueView').contentWindow?.atlasSetTheme?.(currentTheme()); } catch { /* frame navigating */ }
    }
  }
});
window.addEventListener('storage', (e) => {
  if (e.key !== THEME_KEY) return;
  applyTheme(VALID_THEMES.has(e.newValue) ? e.newValue : 'system', false);
});
// The language chosen on a League page before, or else the first that the reader lists.
let language = chosenLanguage() ?? pickLanguage(navigator.languages);
let t = translator(language);
// Sentences in one line. Chinese and Japanese put no space after a full stop.
const sentences = (...parts) => parts.filter(Boolean).join(/^(zh|ja)/.test(language) ? '' : ' ');
// The texts that the page itself carries: English as written there, Chinese beside it.
const fixed = Array.from(document.querySelectorAll('[data-zh]'), (el) => [el, el.textContent.replace(/\s+/g, ' ').trim()]);
const format = (n) => n.toLocaleString('en-US');
const money = (n) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const group = (id, n) =>
  Array.from($(id).querySelectorAll('button')).forEach((b, i) =>
    b.setAttribute('aria-pressed', String(i === n)),
  );
const tok = setupTokscale(() => t, () => { index = 1; render(); });
const tabs = ['insights', 'standings', 'method', 'tokscale'];
const empty = () => ({ version: 1, rows: [] });
const originOf=new WeakMap();
let deviceNumber=0;
let local = empty(),
  imported = empty(),
  sample = false,
  scanned = false,
  index = 0,
  report,
  rank = '',
  revision = 0,
  titled = false,
  dated = false;
let current = periods(Date.now());
let pending = null, reading = false, submitting = false;
let previewSources = [], previewRows = [], previewAll = false;
// Project a completed scan only. Keep imports, previews and exports local,
// and never feed an already merged result back through the resolver.
let projection;
function combinedView() {
  return scanned && !sample && !imported.rows.length && projection?.input === local ? projection.output : null;
}
async function project(input, all) {
  try {
    const res = await fetch('./combined', {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { 'X-League-Local':'scan', 'Content-Type':'application/json' },
      body: JSON.stringify({ rows:input.rows, all }), signal: AbortSignal.timeout(10000),
    });
    if (res.status !== 200) return;
    const output = await res.json();
    if (output.combined && Array.isArray(output.rows)) {
      return { ...output, partial: input.partial || output.partial };
    }
  } catch { /* A local result is still available while disconnected. */ }
}
async function refreshProjection() {
  const input = local;
  if (reading || sample || !scanned || imported.rows.length) return;
  const output = await project(input, !input.since);
  if (local !== input || reading || sample || imported.rows.length) return;
  if (combinedView()?.lastSyncAt === output?.lastSyncAt && !!output === !!combinedView()) return;
  projection = output ? { input, output } : undefined;
  render();
  updateAtlas();
}
setInterval(() => { if (!document.hidden) void refreshProjection(); }, 60000);
let lastBrowse = 0, results = [];
const mode = () => $('mode').checked ? 'join' : 'read';
function restoreMode() {
  $('mode').checked = false;
  try { $('mode').checked = currentAddress(localStorage.getItem('league/joined')) === endpoint(); }
  catch { /* Invalid server or private browsing. */ }
}
const community = new Set();
function changeMode() {
  for (const c of community) c.abort();
  pending = null;
  $('remote').hidden = $('remote').disabled = false;
  $('payload').hidden = $('scoreNote').hidden = $('submit').hidden = mode() !== 'join';
  offerWithdrawal();
  resetBoard();
  paint();
  autoBrowse();
}
// Entries stay on a server until withdrawn, whatever the switch says now, so
// Withdraw shows wherever this browser holds the credential that removes them.
function offerWithdrawal() {
  let held = false;
  try {
    held = Boolean(credential(endpoint()));
  } catch {
    /* No valid server address, or no storage to hold a credential. */
  }
  $('delete').hidden = !held;
  put('browse', mode() === 'join' ? t('Refresh public standings', '刷新公开榜单') : t('View board', '查看榜单'));
  put('joinNote', mode() === 'join'
    ? t('Standings load automatically. Submit sends one score. Withdraw removes earlier entries.', '榜单自动加载。点击提交只发送本期成绩，撤回会删除以前的成绩。')
    : held
      ? t('Read only: viewing sends no score or credential. This browser has submitted to this server before; Withdraw deletes those entries.', '只读：查看不会发送成绩或凭据。这个浏览器以前向此服务器提交过成绩，撤回可以删除它们。')
      : t('Read only. View the distribution without sending a score or credential.', '只读。查看分布，不发送成绩或凭据。'));
}
$('mode').onchange = () => {
  try {
    if (mode() === 'join') {
      localStorage.setItem('league/joined', storedAddress(endpoint()));
      localStorage.setItem('league/last', storedAddress(endpoint()));
    } else localStorage.removeItem('league/joined');
  } catch { /* Apply only in this session. */ }
  changeMode();
};
put('client', location.host);
function example() {
  const rows = [];
  const split = (n, count, i) => Math.floor(n / count) + Number(i < n % count);
  for (const [month, days, total, cache, output] of [
    [current[2], 26, 412300000, 295800000, 26400000],
    [
      current[1],
      Math.min(14, Number(current[0].slice(-2)) - 1),
      35620000,
      26705000,
      1380000,
    ],
  ]) {
    for (let i = 0; i < days; i++)
      rows.push({
        date: month + '-' + String(i + 1).padStart(2, '0'),
        source: 'codex',
        model: 'gpt-5.4',
        total: split(total, days, i),
        cache: split(cache, days, i),
        output: split(output, days, i),
        write: 0,
      });
  }
  rows.push({
    date: current[0],
    source: 'codex',
    model: 'gpt-5.4',
    total: 12847239,
    cache: 9183282,
    output: 714008,
    write: 0,
  });
  return { version: 1, rows };
}
function modal(id) {
  if (id === 'choose') {
    $('moreSources').open = false;
    showSources();
    void checkSources();
  }
  for (const el of $('sheet').querySelectorAll('section'))
    el.hidden = el.id !== id;
  $('sheet').setAttribute('aria-label', $(id).querySelector('h3').textContent);
  $('sheet').showModal();
}
// The fee as far as the field accepts it.
const monthlyFee = () => ($('fee').checkValidity() ? $('fee').valueAsNumber : NaN);
/** What a month comes to per week: so far for the running month, whole for the last. */
function weekly() {
  const [year, month] = report.period.split('-').map(Number);
  const days = index === 1 ? new Date().getUTCDate() : new Date(Date.UTC(year, month, 0)).getUTCDate();
  return (report.total / days) * 7;
}
// What the last line says instead of the active days.
function cardNote() {
  const daily = report.period.length > 7;
  if ($('focus').value === 'value') return valueNote(report, t);
  if ($('focus').value === 'benchmark')
    return daily
      ? t('About # · median $29 · Viberank 2026', '约 # · 中位数 $29 · Viberank 2026').replace('#', money(report.value))
      : t('#× the 61M weekly median · Jellyfish Nov 2026', '每周中位数 6100 万的 # 倍 · Jellyfish 2026 年 11 月').replace('#', (weekly() / median.tokens).toFixed(2));
  return rank;
}
// The titles of the month; a single day has none. The choice is offered beside the card.
function offerTitles() {
  const { period, rows } = report, [year, month] = period.split('-').map(Number);
  const titles = period.length > 7 ? [] : titlesOf(rows,
    { start: period + '-01', end: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) }, current[0],
    { completeSince: sample ? {} : withImports(local.completeSince, imported) })
    .filter((title) => !title.optional).map((title) => titleWords(title, t, language));
  const choice = $('title'), before = choice.value;
  choice.replaceChildren(...[...titles, { id: '', name: t('No title', '不要称号') }].map(({ id, name }) => new Option(name, id)));
  // A chosen title stays for as long as the period on show has it.
  if (titled && [...choice.options].some(({ value }) => value === before)) choice.value = before;
  $('titleRow').hidden = !titles.length;
  report.titles = titles;
}
function drawPoster() {
  const { period, total, awards: earned, partial } = report, month = period.length === 7, words = cardWords(t);
  const title = report.titles.find(({ id }) => id === $('title').value);
  const badgeText = achievementWords(t);
  const showcase = earned.showcase.map((item) => ({
    ...item,
    name: badgeText.badges[item.id]?.title ?? item.title,
  }));
  drawCard($('poster'), {
    title: 'BurnBoard',
    // Latin digits, like the totals beside the date.
    period: (month ? new Date(period).toLocaleDateString(language, { month: 'long', year: 'numeric', timeZone: 'UTC', numberingSystem: 'latn' }) : period) + ' · UTC',
    start: month ? period + '-01' : period,
    span: month ? new Date(Date.UTC(+period.slice(0, 4), +period.slice(5), 0)).getUTCDate() : 1,
    total, days: earned.days, activeDays: earned.days.length, run: earned.longest,
    models: Object.entries(report.byModel).map(([name, tokens]) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens),
    badges: showcase,
    verdict: title && { label: words.verdict, name: title.name, line: title.line, seal: title.id === 'overthinker' ? undefined : words.seal },
    note: cardNote(), sample, partial,
  }, { format: $('format').value, language, words });
}
function paint() {
  const focus = $('focus');
  focus.options[1].disabled = !valueNote(report, t);
  focus.options[2].disabled =
    report.partial ||
    !report.total ||
    (!index && report.priced !== report.total);
  if (focus.selectedOptions[0].disabled) focus.value = 'raw';
  drawPoster();
  showAwards($('awards'), report.awards, report.total, t);
  $('copy').disabled = $('download').disabled = $('share').disabled = !report.total;
  put(
    'shareStatus',
    sample
      ? t('Sample watermark included. No ranking.', '带有示例水印。不含排名。')
      : focus.value === 'value'
        ? t('All tokens priced in USD. Fee and multiplier stay private.', '全部 Token 均已按美元估价。卡片不含月费和倍数。')
        : t('Only the preview is shared. No account details.', '分享的只有这张预览图，不含账号信息。'),
  );
}
function resetBoard() {
  rank = '';
  revision++;
  lastBrowse = 0;
  results = [];
  $('board').replaceChildren();
  put('network', '');
}
function render() {
  current = periods(Date.now());
  group('periods', index);
  const period = current[index];
  if (sample || period !== report?.period) resetBoard();
  const file = sample ? example() : combinedView() ?? merge([local, imported]);
  report = summarize(file, period);
  report.rows = file.rows.flatMap(pieces);
  report.awards = awards(report.rows, report.period);
  offerTitles();
  const { total, cache, unknown, known, output, priced, value, days, partial } =
    report;
  const complete = total && !unknown;
  put('raw', total ? format(total) : '—');
  put('range', period + ' UTC');
  put('cache', complete ? compact(cache) : '—');
  put('net', complete ? compact(total - cache) : '—');
  put('out', complete ? compact(output) : '—');
  const parts = [cache, known - cache - output, output, unknown];
  document
    .querySelectorAll('.bar b')
    .forEach((el, i) => (el.style.flexGrow = total ? parts[i] / total : 0));
  const breakdown = Object.entries(report.bySource)
    .filter(([, n]) => n)
    .sort((a,b) => b[1]-a[1])
    .map(([k, n]) => labels[k] + ' ' + compact(n));
  $('models').hidden = !total;
  $('modelList').replaceChildren();
  for (const [model, count] of Object.entries(report.byModel).sort((a,b) => b[1]-a[1])) {
    const row = document.createElement('div');
    const amount = document.createElement('strong');
    amount.textContent = format(count);
    row.append(model === 'other' ? t('Other / unrecognized', '其他 / 未识别') : model, amount);
    $('modelList').append(row);
  }
  put(
    'mix',
    total
      ? [
          sample ? t('SAMPLE', '示例') : partial ? t('PARTIAL LOGS', '日志不完整') : '',
          ...breakdown,
          complete
            ? ((100 * cache) / total).toFixed(1) + t('% cache reads', '% 为缓存读取')
            : compact(unknown) + t(' without a complete split', ' 没有完整的构成'),
          index ? days + (single(days) ? t(' active day', ' 天活跃') : t(' active days', ' 天活跃')) : '',
        ]
          .filter(Boolean)
          .join('  ·  ')
      : file.rows.length
        ? t('No recorded tokens for this period. Try another date.', '这个周期没有记录到 Token。请换一个日期。')
        : scanned
          ? t('No tokens found in the logs that were read.', '读取的日志里没有找到 Token。')
          : t('Select a source to begin. No logs have been read by League.', '请选择一个来源开始。League 还没有读取任何日志。'),
  );
  $('split').hidden = !total;
  $('counters').replaceChildren();
  for (const [label, count] of [
    [t('New input', '新输入'), report.fresh],
    [t('Cache reads', '缓存读取'), cache],
    [t('Cache writes', '缓存写入'), report.write],
    [t('Output incl. reasoning', '输出（含推理）'), output],
    [t('Unclassified', '未分类'), unknown],
  ]) {
    const item = document.createElement('div');
    item.textContent = label;
    const number = document.createElement('b');
    number.textContent = format(count);
    item.append(number);
    $('counters').append(item);
  }
  put('demo', sample ? t('Exit sample', '退出示例') : t('Try a sample', '看看示例'));
  put('value', priced ? money(value) : '—');
  const fee = monthlyFee();
  $('fee').disabled = index === 0;
  put(
    'multiple',
    index && fee > 0 && priced === total && total && !partial
      ? (value / fee).toFixed(2) + '×'
      : '—',
  );
  const unlisted = Object.keys(report.byModel)
    .filter((model) => !rates.has(model))
    .map((model) => (model === 'other' ? t('Other / unrecognized', '其他 / 未识别') : model));
  put(
    'coverage',
    total
      ? sentences(
          priced
            ? t('# of % tokens priced at standard rates.', '% 个 Token 中有 # 个按标准价计价。').replace('#', format(priced)).replace('%', format(total))
            : t('No matching price breakdown.', '没有能对上价格的构成。'),
          // The names keep their own order inside an Arabic sentence.
          unlisted.length && t('No list price here for #.', '这里没有 # 的目录价。').replace('#', '\u2066' + unlisted.join(', ') + '\u2069'),
          index
            ? t('Multiplier requires full price coverage and monthly fee.', '倍数需要全部 Token 都有价格，并填写月费。')
            : t('Switch to a month for the fee comparison.', '切换到月份才能与月费比较。'),
        )
      : t('List-price estimate. Your actual bill may differ.', '按目录价估算。实际账单可能不同。'),
  );
  const prefix = sample ? t('Sample · ', '示例 · ') : '';
  if (index === 0) {
    put('basis', t('DAILY API EQUIVALENT / 2026', '每日 API 等价金额 / 2026'));
    put('reference', t('$29 median  /  $215 P90', '中位数 $29  /  P90 $215'));
    put(
      'context',
      prefix + sentences(
        priced === total && total && !partial
          ? t('Today so far · #× the published median.', '今天到目前为止 · 已公布中位数的 # 倍。').replace('#', (value / 29).toFixed(2))
          : t('Full price coverage needed for comparison.', '全部 Token 都有价格才能比较。'),
        t('Voluntary coding days, not a population rank.', '来自自愿记录的编码日，不是人群中的名次。'),
      ),
    );
    $('study').href = 'https://www.viberank.app/blog/state-of-ai-coding-2026';
    put('study', t('Viberank · 29,230 coding days across 792 developers ↗', 'Viberank · 792 名开发者的 29,230 个编码日 ↗'));
  } else {
    put('basis', t('WEEKLY TOKENS / NOVEMBER 2026', '每周 Token / 2026 年 11 月'));
    put('reference', t('61M median per developer', '开发者中位数 6100 万'));
    put(
      'context',
      !total || partial
        ? t('Tokens per developer per week, summed over four coding tools. A reference, not a rank.', '每位开发者每周的 Token，四种编码工具合计。仅供参考，不是名次。')
        : prefix + sentences(
            (index === 1
              ? t('This month so far averages # a week, %× the published median.', '本月到目前为止平均每周 #，是已公布中位数的 % 倍。')
              : t('Last month averaged # a week, %× the published median.', '上月平均每周 #，是已公布中位数的 % 倍。'))
              .replace('#', compact(Math.round(weekly()))).replace('%', (weekly() / median.tokens).toFixed(2)),
            t('Other tools and another population: a reference, not a rank.', '工具和人群都不同：仅供参考，不是名次。'),
          ),
    );
    $('study').href = 'https://jellyfish.co/ai-engineering-trends/';
    put('study', t('Jellyfish · AI Engineering Trends, December 2026 · 308K engineers at 1,300+ companies ↗', 'Jellyfish ·《AI Engineering Trends》2026 年 12 月版 · 1,300 多家公司的 30.8 万名工程师 ↗'));
  }
  put(
    'payload',
    sample
      ? t('Samples cannot be submitted.', '示例不能提交。')
      : partial
        ? t('Incomplete scan. Submission disabled.', '扫描不完整，不能提交。')
        : total >= 1000
          ? t('Score to submit · # raw tokens · ', '待提交成绩 · # 个原始 Token · ').replace('#', format(Math.floor(total / 1000) * 1000)) + period
          : t('At least 1,000 recorded tokens required.', '至少需要记录到 1,000 个 Token。'),
  );
  $('submit').disabled = submitting || reading || sample || partial || total < 1000 || total > 1e13;
  $('export').disabled = !local.rows.length;
  $('browse').disabled = sample;
  tok.update(report, sample);
  if (results.length) {
    rank = '';
    $('board').replaceChildren();
    for (const [data, group] of results) showBoard(data, group);
  }
  paint();
  autoBrowse();
}
function tab(i) {
  tabs.forEach((id, j) => ($(id).hidden = i !== j));
  group('tabs', i);
  // The Global board is about this month. A period that the reader chose stays.
  if (tabs[i] === 'tokscale' && !dated && index !== 1) { index = 1; render(); }
  tok.activate(tabs[i] === 'tokscale');
  if (tabs[i] === 'standings') autoBrowse();
}
function buttons(id, fn) {
  $(id)
    .querySelectorAll('button')
    .forEach((el, i) => (el.onclick = () => fn(i)));
}
buttons('periods', (i) => {
  index = i;
  dated = true;
  render();
});
buttons('tabs', tab);
$('fee').oninput = render;
$('focus').onchange = paint;
$('title').onchange = () => { titled = true; paint(); };
$('privacy').onclick = () => modal('policy');
$('scan').onclick = () => modal('choose');
$('files').onclick = () => modal('transfer');
$('close').onclick = () => $('sheet').close();
$('sheet').addEventListener('close', () => { pending = null; });
for (const cancel of document.querySelectorAll('.cancel')) cancel.onclick = $('close').onclick;
$('demo').onclick = () => {
  $('focus').value = 'raw';
  sample = !sample;
  put('notice', '');
  render();
};
$('clear').onclick = () => {
  projection = undefined;
  imported = local = empty();deviceNumber=0;
  sample = scanned = false;
  picker.clear();
  showSources();
  $('fee').value = '';
  $('sheet').close();
  put(
    'notice',
    t('Local reports cleared. Published scores are managed under Community.', '本机报告已清除。已发布的成绩在“社区”里管理。'),
  );
  render();
};
try {
  $('keepHistory').checked = localStorage.getItem('league-keep-history') === 'on';
} catch { $('keepHistory').checked = false; }
$('keepHistory').onchange = () => {
  try { localStorage.setItem('league-keep-history', $('keepHistory').checked ? 'on' : 'off'); }
  catch { /* Only apply the current selection. */ }
};
// Reading and deleting both need a tool to work on.
const sourceInputs = Object.keys(labels).map($).filter((input) => input?.type === 'checkbox');
const selectedSources = () => sourceInputs.filter((input) => input.checked).map((input) => input.id);
function offerSources() {
  $('read').disabled = $('eraseHistory').disabled = !selectedSources().length;
}
// Only the dashboard iframe is opened by selecting BurnBoard. A direct
// address or link from an external page must never initiate a local scan.
const embedded = location.hash === '#dashboard' && window.parent !== window;
let automaticRead = embedded;
let sourceStorage;
try { sourceStorage = localStorage; } catch { /* Session only. */ }
const picker = sourcePicker(sourceInputs.map(input => input.id), sourceStorage);
let checkingSources;
function showSources() {
  for (const { id, checked, visible } of picker.choices()) {
    const input = $(id);
    input.checked = checked;
    const container = $(visible ? 'localSources' : 'otherSources');
    const label = input.closest('label');
    if (label.parentElement !== container) container.append(label);
  }
  $('moreSources').hidden = !$('otherSources').childElementCount;
  offerSources();
}
function checkSources() {
  if (checkingSources) return checkingSources;
  $('sourceStatus').hidden = !!$('localSources').childElementCount;
  put('sourceStatus', t('Checking settings…', '正在检查设置…'));
  checkingSources = picker.discover().then(status => {
    checkingSources = undefined;
    showSources();
    $('sourceStatus').hidden = status === 'ready' || (status === 'empty' && !!$('localSources').childElementCount);
    put('sourceStatus', status === 'failed' ? t('Scan unavailable.', '无法扫描。')
      : t('No local logs found.', '没有找到本机日志。'));
    return status !== 'failed';
  });
  return checkingSources;
}
for (const input of sourceInputs) input.onchange = () => {
  picker.select(input.id, input.checked);
  // Leave the focused checkbox in place until the next opening.
  offerSources();
};
try { $('fullHistory').checked = sourceStorage?.getItem('league-full-history') === 'on'; }
catch { /* Use the shorter range. */ }
$('fullHistory').onchange = () => {
  try { sourceStorage?.setItem('league-full-history', $('fullHistory').checked ? 'on' : 'off'); }
  catch { /* Session only. */ }
};
showSources();
$('eraseHistory').onclick = async () => {
  const selected = selectedSources(), names = selected.map((id) => labels[id]).join(', ');
  if (!confirm(t('Delete local League history and backup for #? Original logs are untouched.', '删除 # 的本机 League 历史和备份？原始日志不受影响。').replace('#', names))) return;
  $('sheet').close();
  try {
    for (const source of selected) {
      const res = await fetch('./scan/' + source, {
        method:'POST', credentials:'omit', redirect:'error',
        headers:{ 'X-League-Local':'scan', 'X-League-Retain':'erase' }
      });
      if (res.status !== 204) throw Error();
    }
    // What was read from these tools goes with their history. Imports and the fee stay.
      local = { ...local, rows: local.rows.filter((row) => !selected.includes(row.source)) };
    render();
    put('notice', t('Saved history deleted for #. Read its logs again to rebuild.', '# 已保存的历史已删除。重新读取日志即可重建。').replace('#', names));
  } catch { put('notice', t('Could not delete all selected history.', '未能删除所选的全部历史。')); }
};
// Why the collector did not read a source, by its answer.
const refusal = (name, status) =>
  (status === 403
    ? t('# is switched off in the dashboard’s source settings.', '# 已在仪表盘的来源设置里关闭。')
    : status === 500
      ? t('# could not be read. Untick Keep daily counters and read again: if that works, its saved history is damaged and can be deleted in this dialog.', '# 读取失败。取消勾选“保存每日统计”后再读一次：如果成功，说明它保存的历史已损坏，可以在这个对话框里删除。')
      : t('# could not be read.', '# 读取失败。')).replace('#', name);
$('read').onclick = () => readLogs();
async function readLogs(automatic = false) {
  const sources = selectedSources();
  if (reading || !sources.length) return;
  // Freeze the selection, history range and retention for this whole read.
  // Only the collector's local scan results can enter the saved report.
  const retain = $('keepHistory').checked, all = $('fullHistory').checked;
  const selected = [...sources].sort();
  const headers = { 'X-League-Local': 'scan' };
  if (all) headers['X-League-History'] = 'all';
  if (retain) {
    headers['X-League-Retain'] = 'local';
    headers['X-League-Batch'] = crypto.randomUUID();
    headers['X-League-Sources'] = selected.join(',');
  }
  reading = true;
  const opening = automatic && !local.rows.length && !imported.rows.length;
  previewSources = opening && retain ? selected : [];
  previewAll = all;
  $('clear').disabled = $('demo').disabled = $('submit').disabled = true;
  updateAtlas();
  $('sheet').close();
  $('scan').disabled = true;
  $('files').disabled = true;
  put('notice', t('Reading selected local logs…', '正在读取所选的本机日志…'));
  const failed = [];
  try {
    const files = [], completeSince = {};
    for (const source of sources) {
      completeSince[source] = unread;
      const res = await fetch('./scan/' + source, {
        method: 'POST',
        headers,
        credentials: 'omit',
        redirect: 'error',
      }).catch(() => null);
      if (!res) {
        failed.push(t('The collector did not answer. Check that it is running.', '采集器没有回应。请确认它正在运行。'));
        break;
      }
      if (res.ok) {
        const file = await res.json();
        files.push(file);
        completeSince[source] = file.completeSince;
        if (opening && !previewRows.length && file.rows?.length && source !== sources.at(-1)) {
          previewRows = merge([file]).rows.flatMap(pieces).map(displayRow);
          updateAtlas();
        }
      } else if (automatic && res.status === 403) {
        delete completeSince[source]; // Disabled in Sources, not a failed scan.
      } else failed.push(refusal(labels[source], res.status));
    }
    // One source that fails does not cost the others their result.
    if (!files.length) throw Error();
    const next = merge(files);
    if (failed.length) next.partial = true;
    merge([next, imported]);
    const output = imported.rows.length ? null : await project(next, all);
    local = next;
    projection = output ? { input:local, output } : undefined;
    local.retainedDates = files.flatMap(x=>x.retainedDates??[]);
    // From which day each source was read in full, for the titles.
    local.completeSince = completeSince;
    // The first day a read without full history covers.
    local.since = all ? undefined : periods(Date.now())[2] + '-01';
    $('focus').value = 'raw';
    sample = false;
    scanned = true;
    put(
      'notice',
      sentences(!local.rows.length
        ? t('No matching counters found. Check source and log settings.', '没有找到匹配的统计。请检查来源和日志设置。')
        : local.retainedDates.length ? t('Includes saved counters for incomplete days. See History.', '包含不完整日期的已保存统计。详见“历史”。') : local.partial
          ? t('Some files were unreadable. Results are partial.', '部分文件无法读取，结果不完整。')
          : failed.length ? t('Only some sources were read. Nothing sent.', '只读取了部分来源。没有发送任何内容。') : t('Local scan complete.', '本机扫描完成。'), ...failed),
    );
  } catch {
    put(
      'notice',
      sentences(...(failed.length ? failed : [t('Scan unavailable.', '无法扫描。')]), t('Previous report retained.', '保留上一份报告。')),
    );
  } finally {
    reading = false;
    previewSources = [];
    previewRows = [];
    previewAll = false;
    $('clear').disabled = $('demo').disabled = false;
    $('scan').disabled = false;
    $('files').disabled = false;
    render();
    updateAtlas();
  }
}
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
$('export').onclick = () =>
  download(
    new Blob([JSON.stringify(local,(k,v)=>k==='check'?undefined:v)], { type: 'application/json' }),
    'BurnBoard-device-' + current[0] + '.json',
  );
$('import').onchange = async (e) => {
  const files = Array.from(e.target.files);
  if (!files.length) return;
  $('sheet').close();
  try {
    if (files.length > 10 || files.reduce((n, f) => n + f.size, 0) > 20000000)
      throw Error();
    const reports = await Promise.all(
      files.map(async (file) => JSON.parse(await file.text())),
    );
    const next = merge([imported, ...reports]);
    const ownership=new Map();
    for(const [i,file] of [imported,...reports].entries())for(const x of file.rows){
      const id=[x.source,x.key,x.date,x.model].join('/');
      if(!ownership.has(id)||ownership.get(id).total<x.total)
        ownership.set(id,{total:x.total,device:i?'Import '+(deviceNumber+i):originOf.get(x)});
    }
    for(const x of next.rows)originOf.set(x,ownership.get([x.source,x.key,x.date,x.model].join('/')).device);
    // A sum past what can be counted is refused here, before the page keeps the file.
    const combined = merge([local, next]);
    for (const period of current) summarize(combined, period);
    imported = next;deviceNumber+=reports.length;
    $('focus').value = 'raw';
    sample = false;
    render();
    put(
      'notice',
      t('Device reports combined locally. Overlapping session buckets count once.', '设备报告已在本机合并。重叠的会话分组只计一次。'),
    );
  } catch {
    put(
      'notice',
      t('Invalid or oversized report. Import up to 10 files, 20 MB combined.', '报告无效或过大。最多导入 10 个文件，合计 20 MB。'),
    );
  }
  e.target.value = '';
};
const pictureName = () =>
  'BurnBoard-' + report.period + (sample ? '-sample' : '') + '-' + $('format').value + '.png';
$('copy').hidden = !canCopy();
$('share').hidden = !canShare();
$('format').onchange = drawPoster;
$('download').onclick = () => savePicture($('poster'), pictureName());
$('copy').onclick = async () => {
  try {
    await copyPicture($('poster'));
    put('shareStatus', t('Copied. Paste it into your post.', '已复制。粘贴到你的帖子里即可。'));
  } catch {
    put('shareStatus', t('Copying did not work here. Save the PNG instead.', '这里无法复制。请改为保存 PNG。'));
  }
};
$('share').onclick = async () => {
  try {
    await sharePicture($('poster'), pictureName());
  } catch {
    put('shareStatus', t('Sharing did not work here. Save the PNG instead.', '这里无法分享。请改为保存 PNG。'));
  }
};

function endpoint() {
  const url = new URL($('server').value);
  if (url.protocol !== 'https:' || url.origin + '/' !== url.href) throw Error();
  return currentAddress(url.origin);
}
function credential(server, create = false) {
  const key = identityKey(server, localStorage);
  let token = localStorage.getItem(key);
  if (!token && create) {
    token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) =>
      x.toString(16).padStart(2, '0'),
    ).join('');
    localStorage.setItem(key, token);
    localStorage.setItem('league/last', storedAddress(server));
  }
  return token;
}
async function request(server, method, body, tier) {
  if (mode() !== 'join' && !['GET', 'DELETE'].includes(method)) throw Error();
  const useCredential = mode() === 'join' || method === 'DELETE';
  const query = tier ? '?' + new URLSearchParams({ period: report.period, tier }) : '';
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
  community.add(controller);
  try {
    const policy = await fetch('./network', {cache:'no-store', credentials:'omit', signal}).then(r => r.json());
    // A feeds-only client may read public standings, even after leaving
    // cloud mode. It must never mint a credential or attach an existing one.
    if (signal.aborted || !(method === 'GET' ? policy.feeds : policy.cloud)) throw Error();
    const token = policy.cloud && useCredential ? credential(server, method === 'PUT') : null;
    if (method === 'DELETE' && !token) throw Error();
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(server + '/v1/league' + query, {
      method,
      headers,
      body: body && JSON.stringify(body),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (!res.ok) throw Object.assign(Error(), { status: res.status });
    return await res.json();
  } finally { community.delete(controller); }
}
// A flood is told apart from the other failures: waiting helps there.
const failure = (error, otherwise) =>
  error.status === 429 ? t('Too many requests. Wait a minute and try again.', '请求过于频繁，请一分钟后再试。') : otherwise;
function showBoard(result, tier) {
  const heading = document.createElement('h3');
  const title = tier === 'Private' ? t('Overall', '总榜') : t('# group', '# 组').replace('#', tier);
  heading.textContent = title;
  $('board').append(heading);
  function line(s) {
    const p = document.createElement('p');
    p.textContent = s;
    $('board').append(p);
  }
  if (result.limited) {
    line(t('Waiting for at least 20 entries. No rank published.', '至少要有 20 份成绩。暂不公布名次。'));
    return;
  }
  if (!Number.isSafeInteger(result.size) || result.size < 20) throw Error();
  const p = result.personal;
  if (
    p && mode() === 'join' && credential(endpoint(),false) &&
    p.thousands === Math.floor(report.total / 1000) &&
    Number.isSafeInteger(p.place) &&
    p.place > 0 &&
    p.place <= result.size &&
    Number.isSafeInteger(p.tied) &&
    p.tied >= 1 &&
    p.place + p.tied - 1 <= result.size &&
    Number.isInteger(p.top) &&
    p.top > 0 &&
    p.top <= 100 &&
    !report.partial &&
    !sample
  ) {
    rank =
      title +
      ' #' +
      format(p.place) +
      ' / ' +
      format(result.size) +
      ' · ' +
      t('Top #% · Community', '前 #% · 社区').replace('#', p.top);
    line(rank + (p.tied > 1 ? ' · ' + t('tied with #', '与 # 人并列').replace('#', p.tied - 1) : ''));
    if (tier === 'Private' && endpoint() === API) {
      challenge($('board'),{period:report.period,rank:p.place,size:result.size,tied:p.tied,local:false},t);
    }
  } else
    line(
      t('# entries', '# 份成绩').replace('#', format(result.size)) +
        (p ? ' · ' + t('Submitted score differs from this preview.', '已提交的成绩与这份预览不同。') : ''),
    );
  if (!p && report.total && Array.isArray(result.cuts)) {
    const score = Math.floor(report.total / 1000);
    let lo = 0, hi = result.size, last = 0, prev = 0, valid = true;
    for (const cut of result.cuts) {
      if (!cut || typeof cut !== 'object' || !Number.isSafeInteger(cut.lessThan) || cut.lessThan <= last ||
          !Number.isSafeInteger(cut.below) || cut.below < prev + 5 || cut.below > result.size - 5) {
        valid = false;
        break;
      }
      if (score >= cut.lessThan) lo = cut.below;
      else if (hi === result.size) hi = cut.below;
      last = cut.lessThan;
      prev = cut.below;
    }
    line(!valid || (lo === 0 && hi === result.size)
      ? t('Not enough separation to estimate a range.', '成绩分布不够分散，无法估计范围。')
      : t('Local comparison · about #% of entries below this score. No exact rank.', '本机对比 · 约 #% 的成绩低于这个分数。没有确切名次。')
        .replace('#', Math.floor(100*lo/result.size) + '–' + Math.ceil(100*hi/result.size)));
  }
}
function autoBrowse() {
  if (mode() !== 'join' || sample || $('standings').hidden || !$('explorer').hidden ||
      submitting || pending?.remove || Date.now() - lastBrowse < 60000) return;
  browse();
}
async function browse() {
  resetBoard();
  lastBrowse = Date.now();
  paint();
  const seq = revision;
  put('network', t('Loading…', '加载中…'));
  try {
    const server = endpoint();
    const tier = $('tier').value;
    for (const group of new Set(['Private', tier])) {
      if (seq !== revision) return;
      const data = await request(server, 'GET', undefined, group);
      if (seq !== revision) return;
      showBoard(data, group);
      results.push([data, group]);
    }
    put(
      'network',
      new URL(server).hostname + ' · ' + report.period + ' UTC · ' + t('self-reported', '自行上报'),
    );
    paint();
  } catch (error) {
    if (seq === revision)
      put('network', failure(error, t('Check the HTTPS League server address and availability.', '请检查 League 服务器的 HTTPS 地址，以及它是否可用。')));
  }
}
$('browse').onclick = browse;
$('server').oninput = () => {
  // Never send a credential or restore participation on a partially typed host.
  $('mode').checked = false;
  changeMode();
};
$('server').onchange = () => { restoreMode(); changeMode(); };
$('tier').onchange = () => { resetBoard(); paint(); autoBrowse(); };
$('submit').onclick = async () => {
  if (mode() !== 'join' || sample || submitting || reading) return;
  if (report.period !== periods(Date.now())[index]) {
    render();
    put('network', t('Period changed. Rescan before submitting.', '周期已变。请重新扫描后再提交。'));
    return;
  }
  let server, body;
  try {
    server = endpoint();
    body = submission(report, $('tier').value);
  } catch {
    put('network', t('Check the HTTPS server and refresh your reporting period.', '请检查 HTTPS 服务器地址，并刷新报告周期。'));
    return;
  }
  const seq = revision;
  submitting = $('submit').disabled = true;
  put('network', t('Submitting…', '正在提交…'));
  try {
    const data = await request(server, 'PUT', body);
    if (!data.accepted) throw Error();
    if (seq === revision) { offerWithdrawal(); await browse(); }
  } catch (error) {
    if (seq === revision)
      put('network', failure(error, t('Submission not confirmed. Check the board or retry.', '提交未得到确认。请查看榜单或重试。')));
  } finally {
    submitting = false;
    $('submit').disabled = reading || sample || report.partial || report.total < 1000 || report.total > 1e13;
  }
};
$('delete').onclick = () => {
  try {
    const server = endpoint();
    if (!credential(server)) throw Error();
    pending = { server, remove: true };
    put('target', t('Remove every entry tied to this browser on #?', '删除这个浏览器在 # 上的全部成绩？').replace('#', server));
    modal('remove');
  } catch {
    put('network', t('No browser credential for that server.', '这个浏览器没有该服务器的凭据。'));
  }
};
$('erase').onclick = async () => {
  if (!pending?.remove) return;
  const { server } = pending;
  pending = null;
  $('sheet').close();
  try {
    await withdrawAll(server, localStorage, async () => {
      if (!(await request(server, 'DELETE')).deleted) throw Error();
    });
    localStorage.removeItem('league/last');
    offerWithdrawal();
    resetBoard();
    paint();
    put('network', t('Entries deleted.', '成绩已删除。'));
  } catch (error) {
    put(
      'network',
      failure(error, t('Deletion not confirmed. Your credential is retained to retry.', '删除未得到确认。凭据已保留，可以重试。')),
    );
  }
};
try {
  $('server').value = currentAddress(localStorage.getItem('league/last')) || API;
} catch {
  /* private browsing */
}
// The League view has an address of its own, so the browser's Back returns
// from it to the report.
async function showView() {
  const open = location.hash === '#dashboard';
  const discovery = open && automaticRead && picker.wantsScan ? checkSources() : null;
  // A frame whose page cannot be fetched shows the browser's error page.
  if (open && !(await fetch('./atlas/index.html', { credentials: 'omit' }).then((res) => res.ok, () => false))) {
    put('notice', t('The local collector is not answering, so the League view cannot open. Start it again, then reload this page.', '本机采集器没有回应，League 视图打不开。请重新启动它，然后刷新本页。'));
    leaveView();
    return;
  }
  matchLanguage();
  $('viewNotice').textContent = '';
  $('explorer').hidden = !open;
  document.body.classList.toggle('exploring', open);
  if (open) window.scrollTo(0,0);
  // Replaced, not loaded anew: a frame that loads a second page adds a step to Back.
  const atlasUrl = new URL('./atlas/index.html', location.href);
  atlasUrl.searchParams.set('theme', currentTheme());
  $('leagueView').contentWindow.location.replace(open ? atlasUrl : 'about:blank');
  if (open && automaticRead) {
    const available = await discovery;
    automaticRead = false;
    if (available && !$('explorer').hidden && !$('sheet').open && !scanned && !sample && !imported.rows.length && selectedSources().length)
      readLogs(true);
    else updateAtlas();
  }
}
// Opened from the report, the view goes back to it. Opened by its address,
// it has nothing behind it.
function leaveView() {
  if (history.state?.report) return history.back();
  history.replaceState(null, '', location.pathname);
  showView();
}
$('explore').onclick = () => {
  history.pushState({ report: true }, '', '#dashboard');
  showView();
};
$('backToReport').onclick = leaveView;
window.addEventListener('popstate', showView);
window.addEventListener('message', e=>{
  if (e.origin!==location.origin || e.source!==$('leagueView').contentWindow ||
      $('explorer').hidden) return;
  if (e.data==='league-read') { matchLanguage(); modal('choose'); return; }
  if (e.data==='league-ready') updateAtlas();
});
function displayRow({date,total,source,model,cache,write,output,reasoning,check}) {
  return {date,total,source,model,cache,write,output,reasoning,check};
}
function updateAtlas() {
  const target = $('leagueView').contentWindow;
  if ($('explorer').hidden || typeof target?.atlasReceive !== 'function') return;
  const result=combinedView() ?? merge([local,imported]);
  // Exclude demo records and session keys from the embedded dashboard.
  const id=x=>[x.source,x.key,x.date,x.model].join('/');
  const originals=new Map(local.rows.map(x=>[id(x),x.total]));
  const imports=new Map(imported.rows.map(x=>[id(x),originOf.get(x)]));
  const rows=result.rows.flatMap(x=>{
    const device=x.device==='cloud'?'cloud':originals.get(id(x))===x.total?'local':imports.get(id(x));
    return pieces(x).map(piece=>({...displayRow(piece),device}));
  });
  target.atlasReceive({rows,circleEnabled:!sample,loading:reading || automaticRead,previewSources,previewRows,previewAll,
    retainedDates:local.retainedDates,partial:result.partial,since:local.since,
    completeSince:withImports(local.completeSince,imported),scanned,theme:currentTheme()});
}
function speak() {
  const translate = translator(language);
  t = translate;
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  for (const [el, english] of fixed) el.textContent = written(translate(english, el.dataset.zh));
  $('periods').setAttribute('aria-label', t('Reporting period', '报告周期'));
  $('close').setAttribute('aria-label', t('Close', '关闭'));
  $('poster').setAttribute('aria-label', t('Share card preview', '分享卡片预览'));
  $('language').setAttribute('aria-label', t('Language', '语言'));
  $('rates').textContent = [
    t('Model · input / read / output / write', '模型 · 输入 / 读取 / 输出 / 写入'),
    ...Array.from(rates, ([k, [input, read, output, write]]) => k + '  ' + [input, read, output, write || '—'].join(' / ')),
  ].join('\n');
}
function changeLanguage(code) {
  language = code;
  speak();
  put('notice', '');
  offerWithdrawal();
  render();
}
languageMenu($('language'), language, true, changeLanguage);
// The League view has a language menu too, and both keep one choice.
function matchLanguage() {
  const chosen = chosenLanguage();
  if (!chosen || chosen === language) return;
  $('language').value = chosen;
  changeLanguage(chosen);
}
speak();
tab(0);
render();
restoreMode();
changeMode();
showView();
