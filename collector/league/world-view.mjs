import { written } from './atlas/language.mjs';

/** The sites of the Global board, in the collector's order. */
export const siteNames = {tokscale:'Tokscale',viberank:'Viberank',clawdboard:'clawdboard'};
const profiles = {tokscale:'https://tokscale.ai/u/',viberank:'https://www.viberank.app/profile/',clawdboard:'https://clawdboard.ai/user/'};
const homes = {tokscale:'https://tokscale.ai/leaderboard',viberank:'https://www.viberank.app/',clawdboard:'https://clawdboard.ai/'};
export const profileLink = (id,name) => profiles[id] + encodeURIComponent(name);

/**
 * The combined board with the local total put in, on one site's entries if `source`
 * names it. The rank is one plus the number of higher totals, and the field counts
 * the local entry. While that entry is in, the row marked as the user's own is out.
 */
export function worldStandings(world,total,source='') {
  const me = total ? world.me?.toLowerCase() : undefined;
  const others = world.entries.filter(e => (!source || e.sources.includes(source)) && e.name.toLowerCase() !== me);
  const rows = others.map(e => ({...e}));
  const sites = world.sources.filter(s => !source || s.id === source);
  // Nobody knows how many people the cut-off rows of a site would add.
  const atBest = sites.some(s => s.truncated);
  let position = null, tied = 0, ahead = null;
  if (total) {
    const higher = others.filter(e => e.score > total).length;
    position = higher + 1;
    tied = 1 + others.filter(e => e.score === total).length;
    if (others.length && !atBest) ahead = Math.floor(100*(others.length-higher-tied+1)/others.length);
    rows.splice(higher,0,{name:'YOU',score:total,sources:[],local:true});
  }
  let rank = 0;
  rows.forEach((row,i) => {
    if (!i || row.score < rows[i-1].score) rank = i+1;
    row.rank = rank;
  });
  return {position,tied,ahead,atBest,rows,size:rows.length,missing:sites.filter(s => s.fetched === null).map(s => s.id)};
}

/** The first rows and those around the local one, with null for the rows between them. */
export function around(rows) {
  const at = rows.findIndex(row => row.local);
  if (at < 0) return rows.slice(0,10);
  const shown = [];
  let last = -1;
  rows.forEach((row,i) => {
    if (i >= 5 && Math.abs(i-at) > 3) return;
    if (i-last === 2) shown.push(rows[i-1]);
    else if (i-last > 2) shown.push(null);
    shown.push(row);
    last = i;
  });
  return shown;
}

export const utcTime = ms => new Date(ms).toISOString().slice(0,16).replace('T',' ')+' UTC';
const number = n => n.toLocaleString('en-US');

/** The Global board on the report page. `send` asks the collector, `changed` draws the page again. */
export function setupWorld(send,changed) {
  const el = id => document.getElementById(id);
  const filter = el('worldFilter'), find = el('worldFind');
  let source = '', standing, drawn, t;
  function node(parent,tag,text,name) {
    const it = document.createElement(tag);
    if (text) it.textContent = written(text);
    if (name) it.className = name;
    parent.append(it);
    return it;
  }
  function link(parent,text,url) {
    const it = node(parent,'a',text+' ↗');
    it.href = url;
    it.target = '_blank';
    it.rel = 'noreferrer';
  }
  function row(list,entry) {
    if (!entry) return node(list,'li','···','gap');
    const it = node(list,'li','',entry.local ? 'mine' : '');
    node(it,'span','#'+number(entry.rank),'rank');
    const who = node(it,'div','','who');
    // A long handle is cut off here. The tooltip has it in full.
    node(who,'b',entry.local ? t('You · local','我 · 试排') : '@'+entry.name).title = entry.local ? '' : '@'+entry.name;
    const from = node(who,'small');
    if (entry.local) from.textContent = t('Local estimate, not submitted','本机估算，未提交');
    for (const id of entry.sources) link(from,siteNames[id],profileLink(id,entry.name));
    node(it,'span',number(entry.score),'score');
    return it;
  }
  for (const [id,name] of [['',''],...Object.entries(siteNames)]) {
    const button = node(filter,'button',name);
    button.type = 'button';
    button.onclick = () => { source = id; changed(); };
  }
  function search() {
    const text = find.value.trim().replace(/^@/,'').toLowerCase(), list = el('worldFound');
    list.replaceChildren();
    if (!text || !standing) return;
    const found = standing.rows.filter(r => !r.local && r.name.toLowerCase().includes(text))
      // The handle itself comes before longer ones that contain it.
      .sort((a,b) => (b.name.toLowerCase() === text) - (a.name.toLowerCase() === text)).slice(0,5);
    if (!found.length) node(list,'li',t('No such handle on this board.','这个榜上没有这个账号名。'),'gap');
    for (const entry of found) {
      const button = node(row(list,entry),'button',t('This is me','这是我'));
      button.type = 'button';
      button.onclick = () => { find.value = ''; send('me',{name:entry.name}); };
    }
  }
  find.oninput = search;
  el('worldMeUndo').onclick = () => send('me',{name:null});
  return {
    get source() { return source; },
    /** Fills the board and returns its standings. */
    show(world,total,words) {
      t = words;
      const id = JSON.stringify([world.period,world.me,world.sources,total,source,document.documentElement.lang]);
      // The page asks for the state again and again. Rows that stay the same stay in place.
      if (id === drawn) return standing;
      drawn = id;
      standing = worldStandings(world,total,source);
      const {position,size,ahead,atBest,tied} = standing;
      Array.from(filter.children).forEach((button,i) => {
        if (!i) button.textContent = t('All','全部');
        button.setAttribute('aria-pressed',String(source === ['',...Object.keys(siteNames)][i]));
      });
      filter.setAttribute('aria-label',t('Source','来源'));
      el('worldPeriod').textContent = written(world.period+' UTC'+(position ? ' · '+t('LOCAL ESTIMATE','本机估算') : ''));
      const place = el('worldPlace');
      place.replaceChildren();
      if (position && atBest) node(place,'small',t('At best','最好也只是'));
      node(place,'b',position ? '#'+number(position) : number(size));
      node(place,'span',position ? '/ '+number(size)+(atBest ? '+' : '') : t('public entries','个公开成绩'));
      el('worldAhead').textContent = written([
        ahead === null ? '' : t('Ahead of #% of this board','超过榜上的 #%').replace('#',ahead),
        tied > 1 ? t('tied with #','与 # 人并列').replace('#',tied-1) : '',
        atBest ? t('clawdboard shows its first 50 only, so there may be more ahead.','clawdboard 只给出前 50 名，前面可能还有人。') : '',
      ].filter(Boolean).join(' · '));
      const bar = el('worldBar');
      bar.hidden = ahead === null;
      if (ahead !== null) [ahead,100-ahead].forEach((n,i) => { bar.children[i].style.flexGrow = n; });
      const rows = el('worldRows');
      rows.replaceChildren();
      for (const entry of around(standing.rows)) row(rows,entry);
      el('worldMe').hidden = !world.me;
      el('worldMeName').textContent = world.me ? written(t('# is marked as you. While your local total is in, that row is left out, so you count once.','# 已标记为你。排入本机总量时会略去那一行，你只算一次。').replace('#','@'+world.me)) : '';
      const sites = el('worldSites');
      sites.replaceChildren();
      for (const s of world.sources) {
        const line = node(sites,'li');
        link(line,siteNames[s.id],homes[s.id]);
        node(line,'span',s.fetched === null
          ? s.failed ? t('Missing · the last download failed','缺少 · 上次下载失败') : t('Missing · not downloaded yet','缺少 · 尚未下载')
          : t('# entries','# 份成绩').replace('#',number(s.count))+' · '+utcTime(s.fetched)+(s.failed ? ' · '+t('last refresh failed','上次刷新失败') : ''));
      }
      search();
      return standing;
    },
  };
}
