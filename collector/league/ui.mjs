import { challenge } from './challenge.mjs';
import { setupTokscale } from './tokscale-view.mjs';
import {awards, showAwards} from './awards.mjs';
import { compact, sources as labels, merge, summarize, submission, periods, rates } from './stats.mjs';
import { cardWords, drawCard } from './card.mjs';
import { canCopy, canShare, copyPicture, savePicture, sharePicture } from './share.mjs';
import { translator } from './atlas/language.mjs';
const $ = (id) => document.getElementById(id);
const put = (id, value) => {
  $(id).textContent = value;
};
const format = (n) => n.toLocaleString('en-US');
const money = (n) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const group = (id, n) =>
  Array.from($(id).querySelectorAll('button')).forEach((b, i) =>
    b.setAttribute('aria-pressed', String(i === n)),
  );
const tok = setupTokscale();
const tabs = ['insights', 'standings', 'method', 'tokscale'];
const empty = () => ({ version: 1, rows: [] });
const originOf=new WeakMap();
let deviceNumber=0;
let local = empty(),
  imported = empty(),
  sample = false,
  index = 0,
  report,
  rank = '',
  revision = 0;
let current = periods(Date.now());
let pending = null;
const mode = () => $('mode').checked ? 'join' : 'read';
$('mode').checked = false;
const community = new Set();
function changeMode() {
  for (const c of community) c.abort();
  pending = null;
  $('remote').hidden = $('remote').disabled = false;
  if (mode() === 'join')
    put('joinNote', 'Review and confirm each score. No automatic uploads. Withdraw before leaving to delete past entries.');
  $('payload').hidden = $('submit').hidden = mode() !== 'join';
  offerWithdrawal();
  resetBoard();
  paint();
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
  $('delete').hidden = mode() !== 'join' && !held;
  if (mode() !== 'join')
    put('joinNote', held
      ? 'Read only: viewing sends no score or credential. This browser has submitted to this server before; Withdraw deletes those entries.'
      : 'Read only. View the distribution without sending a score or credential.');
}
$('mode').onchange = changeMode;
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
  for (const el of $('sheet').querySelectorAll('section'))
    el.hidden = el.id !== id;
  $('sheet').showModal();
}
// What the last line says instead of the active days.
function cardNote() {
  const daily = report.period.length > 7, fee = $('fee').valueAsNumber;
  if ($('focus').value === 'value')
    return 'About ' + money(report.value) + ' at list prices' + (!daily && fee > 0 ? ' · ' + (report.value / fee).toFixed(2) + '× the fee' : '');
  if ($('focus').value === 'benchmark')
    return daily
      ? 'About ' + money(report.value) + ' · median $29 · Viberank 2026'
      : (report.total / 51e6).toFixed(2) + '× the 51M median · Jellyfish Q1 2026';
  return rank;
}
function drawPoster() {
  const { period, total, awards: earned, partial } = report, month = period.length === 7;
  drawCard($('poster'), {
    title: 'AI Usage League',
    period: (month ? new Date(period).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : period) + ' · UTC',
    start: month ? period + '-01' : period,
    span: month ? new Date(Date.UTC(+period.slice(0, 4), +period.slice(5), 0)).getUTCDate() : 1,
    total, days: earned.days, activeDays: earned.days.length, run: earned.longest,
    models: Object.entries(report.byModel).map(([name, tokens]) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens),
    badges: earned.badges.map((badge) => badge[3]),
    note: cardNote(), sample, partial,
  }, { format: $('format').value, words: cardWords(translator('en')) });
}
function paint() {
  const focus = $('focus');
  focus.options[1].disabled =
    report.partial || !report.total || report.priced !== report.total;
  focus.options[2].disabled =
    report.partial ||
    !report.total ||
    (!index && report.priced !== report.total);
  if (focus.selectedOptions[0].disabled) focus.value = 'raw';
  drawPoster();
  showAwards($('awards'), report.awards, report.total);
  $('copy').disabled = $('download').disabled = $('share').disabled = !report.total;
  put(
    'shareStatus',
    sample
      ? 'Sample watermark included. No ranking.'
      : focus.value === 'value'
        ? 'This card can reveal your fee through the multiplier.'
        : 'Only the preview is shared. No account details.',
  );
}
function resetBoard() {
  rank = '';
  revision++;
  $('board').replaceChildren();
  put('network', '');
}
function render() {
  resetBoard();
  current = periods(Date.now());
  group('periods', index);
  const period = current[index];
  const file = sample ? example() : merge([local, imported]);
  report = summarize(file, period);
  report.awards = awards(file.rows, report.period);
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
    row.append(model === 'other' ? 'Other / unrecognized' : model, amount);
    $('modelList').append(row);
  }
  put(
    'mix',
    total
      ? [
          sample ? 'SAMPLE' : partial ? 'PARTIAL LOGS' : '',
          ...breakdown,
          complete
            ? ((100 * cache) / total).toFixed(1) + '% cache reads'
            : compact(unknown) + ' without a complete split',
          index ? days + ' active day' + (days === 1 ? '' : 's') : '',
        ]
          .filter(Boolean)
          .join('  ·  ')
      : file.rows.length
        ? 'No recorded tokens for this period. Try another date.'
        : 'Select a source to begin. No logs have been read by League.',
  );
  $('split').hidden = !total;
  $('counters').replaceChildren();
  for (const [label, count] of [
    ['New input', report.fresh],
    ['Cache reads', cache],
    ['Cache writes', report.write],
    ['Output incl. reasoning', output],
    ['Unclassified', unknown],
  ]) {
    const item = document.createElement('div');
    item.textContent = label;
    const number = document.createElement('b');
    number.textContent = format(count);
    item.append(number);
    $('counters').append(item);
  }
  put('demo', sample ? 'Exit sample' : 'Try a sample');
  put('value', priced ? money(value) : '—');
  const fee = $('fee').valueAsNumber;
  $('fee').disabled = index === 0;
  put(
    'multiple',
    index && fee > 0 && priced === total && total && !partial
      ? (value / fee).toFixed(2) + '×'
      : '—',
  );
  const unlisted = Object.keys(report.byModel)
    .filter((model) => !rates.has(model))
    .map((model) => (model === 'other' ? 'Other / unrecognized' : model));
  put(
    'coverage',
    total
      ? (priced
          ? format(priced) +
            ' of ' +
            format(total) +
            ' tokens priced at standard rates. '
          : 'No matching price breakdown. ') +
          (unlisted.length ? 'No list price here for ' + unlisted.join(', ') + '. ' : '') +
          (index
            ? 'Multiplier requires full price coverage and monthly fee.'
            : 'Switch to a month for the fee comparison.')
      : 'List-price estimate. Your actual bill may differ.',
  );
  const prefix = sample ? 'Sample · ' : '';
  if (index === 0) {
    put('basis', 'DAILY API EQUIVALENT / 2026');
    put('reference', '$29 median  /  $215 P90');
    put(
      'context',
      prefix +
        (priced === total && total && !partial
          ? 'Today so far · ' +
            (value / 29).toFixed(2) +
            '× the published median. '
          : 'Full price coverage needed for comparison. ') +
        'Voluntary coding days, not a population rank.',
    );
    $('study').href = 'https://www.viberank.app/blog/state-of-ai-coding-2026';
    put('study', 'Viberank · 29,230 coding days across 792 developers ↗');
  } else {
    put('basis', 'MONTHLY TOKENS / Q1 2026');
    put('reference', '51M median  /  380M P90');
    put(
      'context',
      !total || partial
        ? 'Monthly coding tokens including cache. No extrapolation or global rank.'
        : prefix +
            (index === 1 ? 'Month to date' : 'Last month') +
            ' recorded ' +
            (total / 51e6).toFixed(2) +
            '× the published monthly median' +
            (total >= 380e6 ? ' and reached the P90 threshold' : '') +
            '. Historical reference only.',
    );
    $('study').href =
      'https://jellyfish.co/blog/is-tokenmaxxing-cost-effective-new-data-from-jellyfish-explains/';
    put('study', 'Jellyfish · 12,000 developers at 200 companies ↗');
  }
  put(
    'payload',
    sample
      ? 'Samples cannot be submitted.'
      : partial
        ? 'Incomplete scan. Submission disabled.'
        : total >= 1000
          ? 'Score to submit · ' +
            format(Math.floor(total / 1000) * 1000) +
            ' raw tokens · ' +
            period
          : 'At least 1,000 recorded tokens required.',
  );
  $('submit').disabled = sample || partial || total < 1000 || total > 1e13;
  $('export').disabled = !local.rows.length;
  $('browse').disabled = sample;
  tok.update(report, sample);
  paint();
}
function tab(i) {
  tabs.forEach((id, j) => ($(id).hidden = i !== j));
  group('tabs', i);
  tok.activate(tabs[i] === 'tokscale');
}
function buttons(id, fn) {
  $(id)
    .querySelectorAll('button')
    .forEach((el, i) => (el.onclick = () => fn(i)));
}
buttons('periods', (i) => {
  index = i;
  render();
});
buttons('tabs', tab);
$('fee').oninput = render;
$('focus').onchange = paint;
$('privacy').onclick = () => modal('policy');
$('scan').onclick = () => modal('choose');
$('files').onclick = () => modal('transfer');
$('close').onclick = () => $('sheet').close();
$('demo').onclick = () => {
  sample = !sample;
  put('notice', '');
  render();
};
$('clear').onclick = () => {
  imported = local = empty();deviceNumber=0;
  sample = false;
  $('fee').value = '';
  $('sheet').close();
  put(
    'notice',
    'Local reports cleared. Published scores are managed under Community.',
  );
  render();
};
try {
  $('keepHistory').checked = localStorage.getItem('league-keep-history') !== 'off';
} catch { $('keepHistory').checked = false; }
$('keepHistory').onchange = () => {
  try { localStorage.setItem('league-keep-history', $('keepHistory').checked ? 'on' : 'off'); }
  catch { /* Only apply the current selection. */ }
};
$('eraseHistory').onclick = async () => {
  const selected = Object.keys(labels).filter(id => $(id).checked);
  if (!selected.length) return alert('Select tools first.');
  if (!confirm('Delete local League history and backup for ' + selected.join(', ') + '? Original logs are untouched.')) return;
  $('sheet').close();
  try {
    for (const source of selected) {
      const res = await fetch('./scan/' + source, {
        method:'POST', credentials:'omit', redirect:'error',
        headers:{ 'X-League-Local':'scan', 'X-League-Retain':'erase' }
      });
      if (res.status !== 204) throw Error();
    }
    $('clear').click();
    put('notice','Selected history deleted. Read logs again to rebuild.');
  } catch { put('notice','Could not delete all selected history.'); }
};
// Why the collector did not read a source, by its answer.
const refusals = {
  403: ' is switched off in the dashboard’s source settings.',
  429: ' was not read: another read is running. Try again in a moment.',
  500: ' could not be read. Untick Keep daily counters and read again: if that works, its saved history is damaged and can be deleted in this dialog.',
};
$('read').onclick = async () => {
  const sources = Object.keys(labels).filter((id) => $(id).checked);
  if (!sources.length) return;
  $('sheet').close();
  $('scan').disabled = true;
  $('files').disabled = true;
  put('notice', 'Reading selected local logs…');
  const all = $('fullHistory').checked, failed = [];
  try {
    const files = [];
    for (const source of sources) {
      const res = await fetch('./scan/' + source, {
        method: 'POST',
        headers: { 'X-League-Local': 'scan', ...($('keepHistory').checked ? {'X-League-Retain':'local'} : {}), ...(all ? {'X-League-History':'all'} : {}) },
        credentials: 'omit',
        redirect: 'error',
      }).catch(() => null);
      if (!res) {
        failed.push('The collector did not answer. Check that it is running.');
        break;
      }
      if (res.ok) files.push(await res.json());
      else failed.push(labels[source] + (refusals[res.status] ?? ' could not be read.'));
    }
    // One source that fails does not cost the others their result.
    if (!files.length) throw Error();
    const next = merge(files);
    merge([next, imported]);
    local = next;
    local.retainedDates = files.flatMap(x=>x.retainedDates??[]);
    // The first day a read without full history covers.
    local.since = all ? undefined : periods(Date.now())[2] + '-01';
    sample = false;
    render();
    put(
      'notice',
      [!local.rows.length
        ? 'No matching counters found. Check source and log settings.'
        : local.retainedDates.length ? 'Includes saved counters for incomplete days. See History.' : local.partial
          ? 'Some files were unreadable. Results are partial.'
          : failed.length ? 'Only some sources were read. Nothing sent.' : 'Local scan complete. Nothing sent.', ...failed].join(' '),
    );
  } catch {
    put(
      'notice',
      [...(failed.length ? failed : ['Scan unavailable.']), 'Previous report retained.'].join(' '),
    );
  } finally {
    $('scan').disabled = false;
    $('files').disabled = false;
  }
};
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
    'private-league.json',
  );
$('import').onchange = async (e) => {
  const files = Array.from(e.target.files);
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
    merge([local, next]);
    imported = next;deviceNumber+=reports.length;
    sample = false;
    render();
    put(
      'notice',
      'Device reports combined locally. Overlapping session buckets count once.',
    );
  } catch {
    put(
      'notice',
      'Invalid or oversized report. Import up to 10 files, 20 MB combined.',
    );
  }
  e.target.value = '';
};
const pictureName = () =>
  'AI-Usage-League-' + report.period + (sample ? '-sample' : '') + '-' + $('format').value + '.png';
$('copy').hidden = !canCopy();
$('share').hidden = !canShare();
$('format').onchange = drawPoster;
$('download').onclick = () => savePicture($('poster'), pictureName());
$('copy').onclick = async () => {
  try {
    await copyPicture($('poster'));
    put('shareStatus', 'Copied. Paste it into your post.');
  } catch {
    put('shareStatus', 'Copying did not work here. Save the PNG instead.');
  }
};
$('share').onclick = async () => {
  try {
    await sharePicture($('poster'), pictureName());
  } catch {
    put('shareStatus', 'Sharing did not work here. Save the PNG instead.');
  }
};

function endpoint() {
  const url = new URL($('server').value);
  if (url.protocol !== 'https:' || url.origin + '/' !== url.href) throw Error();
  return url.origin;
}
function credential(server, create = false) {
  const key = 'league/v1/' + server;
  let token = localStorage.getItem(key);
  if (!token && create) {
    token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) =>
      x.toString(16).padStart(2, '0'),
    ).join('');
    localStorage.setItem(key, token);
    localStorage.setItem('league/last', server);
  }
  return token;
}
async function request(server, method, body, tier) {
  if (mode() !== 'join' && !['GET', 'DELETE'].includes(method)) throw Error();
  const token = mode() === 'join' || method === 'DELETE' ? credential(server, method === 'PUT') : null;
  if (method === 'DELETE' && !token) throw Error();
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  if (body) headers['Content-Type'] = 'application/json';
  const query = tier
    ? '?' + new URLSearchParams({ period: report.period, tier })
    : '';
  const controller = new AbortController();
  community.add(controller);
  try {
  const res = await fetch(server + '/v1/league' + query, {
    method,
    headers,
    body: body && JSON.stringify(body),
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
  });
  if (!res.ok) throw Error();
  return await res.json();
  } finally { community.delete(controller); }
}
function showBoard(result, tier) {
  const heading = document.createElement('h3');
  const title = tier === 'Private' ? 'Overall' : tier + ' group';
  heading.textContent = title;
  $('board').append(heading);
  function line(s) {
    const p = document.createElement('p');
    p.textContent = s;
    $('board').append(p);
  }
  if (result.limited) {
    line('Waiting for at least 20 entries. No rank published.');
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
      ' · Top ' +
      p.top +
      '% · Community';
    line(rank + (p.tied > 1 ? ' · tied with ' + (p.tied - 1) : ''));
    if (tier === 'Private' && endpoint() === 'https://league-api.sailinglabs.ai') {
      challenge($('board'),{period:report.period,rank:p.place,size:result.size,tied:p.tied,local:false});
    }
  } else
    line(
      format(result.size) +
        ' entries' +
        (p ? ' · Submitted score differs from this preview.' : ''),
    );
  if (!p && report.total && Array.isArray(result.cuts)) {
    const score = Math.floor(report.total / 1000);
    let lo = 0, hi = result.size;
    for (const {lessThan, below} of result.cuts) {
      if (score >= lessThan) lo = below;
      else { hi = below; break; }
    }
    line(lo === 0 && hi === result.size
      ? 'Not enough separation to estimate a range.'
      : 'Local comparison · about ' + Math.floor(100*lo/result.size) + '–' +
        Math.ceil(100*hi/result.size) + '% of entries below this score. No exact rank.');
  }
}
async function browse() {
  resetBoard();
  paint();
  const seq = revision;
  put('network', 'Loading…');
  try {
    const server = endpoint();
    const tier = $('tier').value;
    for (const t of new Set(['Private', tier])) {
      if (seq !== revision) return;
      const data = await request(server, 'GET', undefined, t);
      if (seq !== revision) return;
      showBoard(data, t);
    }
    put(
      'network',
      new URL(server).hostname + ' · ' + report.period + ' UTC · self-reported',
    );
    paint();
  } catch {
    if (seq === revision)
      put('network', 'Check the HTTPS League server address and availability.');
  }
}
$('browse').onclick = browse;
for (const id of ['server', 'tier'])
  $(id).oninput = () => {
    offerWithdrawal();
    resetBoard();
    paint();
  };
$('submit').onclick = () => {
  try {
    if (mode() !== 'join' || sample || periods(Date.now())[index] !== report.period) throw Error();
    const server = endpoint(),
      body = submission(report, $('tier').value);
    pending = { server, body, revision };
    put(
      'review',
      server +
        ' · ' +
        body.period +
        ' UTC · ' +
        format(body.thousands * 1000) +
        ' tokens · ' +
        (body.tier === 'Private' ? 'no budget group' : body.tier),
    );
    modal('consent');
  } catch {
    put('network', 'Check the HTTPS server and refresh your reporting period.');
  }
};
$('send').onclick = async () => {
  if (
    mode() !== 'join' || !pending ||
    pending.revision !== revision ||
    sample ||
    pending.body?.period !== periods(Date.now())[index]
  ) {
    $('sheet').close();
    render();
    put('network', 'Period changed. Rescan before submitting.');
    return;
  }
  const { server, body } = pending;
  pending = null;
  $('sheet').close();
  $('submit').disabled = true;
  put('network', 'Submitting…');
  try {
    const data = await request(server, 'PUT', body);
    if (!data.accepted) throw Error();
    if (server === endpoint()) await browse();
  } catch {
    put('network', 'Submission not confirmed. Check the board or retry.');
  } finally {
    $('submit').disabled =
      sample || report.partial || report.total < 1000 || report.total > 1e13;
  }
};
$('delete').onclick = () => {
  try {
    const server = endpoint();
    if (!credential(server)) throw Error();
    pending = { server, remove: true };
    put('target', 'Remove every entry tied to this browser on ' + server + '?');
    modal('remove');
  } catch {
    put('network', 'No browser credential for that server.');
  }
};
$('erase').onclick = async () => {
  if (!pending?.remove) return;
  const { server } = pending;
  pending = null;
  $('sheet').close();
  try {
    if (!(await request(server, 'DELETE')).deleted) throw Error();
    localStorage.removeItem('league/v1/' + server);
    localStorage.removeItem('league/last');
    offerWithdrawal();
    resetBoard();
    paint();
    put('network', 'Entries deleted.');
  } catch {
    put(
      'network',
      'Deletion not confirmed. Your credential is retained to retry.',
    );
  }
};
put(
  'rates',
  [
    'Model · input / read / output / write',
    ...Array.from(rates, ([k, v]) => k + '  ' + v.join(' / ')),
  ].join('\n'),
);
try {
  $('server').value = localStorage.getItem('league/last') || 'https://league-api.sailinglabs.ai';
} catch {
  /* private browsing */
}
$('explore').onclick = async () => {
  // A frame whose page cannot be fetched shows the browser's error page.
  const reachable = await fetch('./atlas/index.html', { credentials: 'omit' }).then((res) => res.ok, () => false);
  if (!reachable) {
    put('notice', 'The local collector is not answering, so the League view cannot open. Start it again, then reload this page.');
    return;
  }
  $('explorer').hidden=false;
  document.body.classList.add('exploring');
  window.scrollTo(0,0);
  $('leagueView').src = './atlas/index.html';
};
$('backToReport').onclick = () => {
  $('explorer').hidden=true;
  document.body.classList.remove('exploring');
  $('leagueView').removeAttribute('src');
};
window.addEventListener('message', e=>{
  if (e.origin!==location.origin || e.source!==$('leagueView').contentWindow ||
      e.data!=='league-ready' || $('explorer').hidden) return;
  const result=merge([local,imported]);
  // Exclude demo records and session keys from the embedded dashboard.
  const id=x=>[x.source,x.key,x.date,x.model].join('/');
  const originals=new Map(local.rows.map(x=>[id(x),x.total]));
  const imports=new Map(imported.rows.map(x=>[id(x),originOf.get(x)]));
  const rows=result.rows.map(x=>{
    const {date,total,source,model,cache,write,output,reasoning}=x;
    return {date,total,source,model,cache,write,output,reasoning,check:x.check,
      device:originals.get(id(x))===total?'local':imports.get(id(x))};
  });
  e.source.atlasReceive({rows,retainedDates:local.retainedDates,partial:result.partial,since:local.since,sample});
});
tab(0);
render();
changeMode();

if(location.hash==='#dashboard')$('explore').click();
