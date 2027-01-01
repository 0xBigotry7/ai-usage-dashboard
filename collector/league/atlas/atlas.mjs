import { medalIcon } from '../medals.mjs';
import { inspectMedal } from './medal-viewer.mjs';
import { chosenLanguage, languageMenu, pickLanguage, single, translator, writeOn, written } from './language.mjs';
import { achievementWords, awards as computeAwards, CATEGORY_FILTERS, matchesFilter } from '../awards.mjs';
import { cardWords, drawCard, formatTierLabel, tierOf, tiers, valueNote } from '../card.mjs';
import { closeRace, medianLine, titlesOf, titleWords } from '../titles.mjs';
import { canCopy, canShare, copyPicture, savePicture, sharePicture } from '../share.mjs';
import { MODEL_ALIASES } from '../pricing-core.mjs';
import { compact as short, boardSources as sources, summarize, rates } from '../stats.mjs';

const day = ms=>new Date(ms).toISOString().slice(0,10);
const unit=86400000;
const THEME_KEY='league-theme';
const VALID_THEMES=new Set(['light','dark']);
let onThemeChange=null;
let lastPaintedTheme=null;

export function resolveTheme(explicit) {
  if(VALID_THEMES.has(explicit))return explicit;
  if(typeof document!=='undefined'){
    const attr=document.documentElement?.dataset?.theme;
    if(VALID_THEMES.has(attr))return attr;
  }
  if(typeof window!=='undefined'&&typeof window.matchMedia==='function'){
    return window.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';
  }
  return 'dark';
}

export function isLightTheme() {
  return resolveTheme()==='light';
}

export function themePalette(theme=resolveTheme()) {
  if(theme==='light'){
    return {
      ribbon:['#0D9488','#2563EB','#4F46E5','#0284C7','#14B8A6'],
      ribbonAlphaBase:.14,
      ribbonAlphaAmp:.22,
      chartTop:'#0D9488',
      chartBottom:'#2563EB',
      chartGrid:'rgba(15,23,42,.08)',
      mix:['#2563EB','#059669','#7C3AED','#D97706','#475569'],
      clients:['#EA580C','#4F46E5','#0284C7','#0D9488','#DB2777','#7C3AED','#CA8A04'],
      hues:['#2563EB','#0284C7','#0D9488','#D97706','#7C3AED','#4F46E5','#475569'],
      pulseCurrent:'#0D9488',
      pulsePrevious:'#94A3B8',
      terrainEmpty:'#DCE4F0',
      terrainEmptyStroke:'rgba(15,23,42,.09)',
      terrainPick:'#0F172A',
      terrainSat:74,
      terrainLight:true,
      trendGrid:'rgba(15,23,42,.09)',
      trendCursor:'rgba(15,23,42,.45)',
      duelColors:['#4F46E5','#0D9488'],
      duelGrid:'rgba(15,23,42,.1)',
      duelFocus:'rgba(15,23,42,.42)',
    };
  }
  return {
    ribbon:['#88f3de','#95acff','#675eea','#ccb9ff','#90e4ff'],
    ribbonAlphaBase:.34,
    ribbonAlphaAmp:.45,
    chartTop:'#a9f7e0',
    chartBottom:'#556cd4',
    chartGrid:null,
    mix:['#3b82f6','#10b981','#a78bfa','#f59e0b','#e2e8f0'],
    clients:['#fb923c','#818cf8','#38bdf8','#34d399','#f472b6','#a78bfa','#facc15'],
    hues:['#96a3ff','#58c5e5','#84dfbe','#e9b880','#c4a2f5','#7594c9','#a0a8bb'],
    pulseCurrent:'#9de8da',
    pulsePrevious:'#878fb6',
    terrainEmpty:'#272c3b',
    terrainEmptyStroke:null,
    terrainPick:'#fff',
    terrainSat:68,
    terrainLight:false,
    trendGrid:'#888da633',
    trendCursor:'#ffffff88',
    duelColors:['#aba2ff','#60e5cb'],
    duelGrid:'#303440',
    duelFocus:'#808499',
  };
}

function syncThemeToggleButton() {
  if(typeof document==='undefined')return;
  const toggle=document.getElementById('theme');
  if(!toggle)return;
  const light=resolveTheme()==='light';
  toggle.textContent=light?'☾':'☀';
  toggle.setAttribute('aria-pressed',String(light));
}

export function setAtlasTheme(theme,{persist=false,redraw=true}={}) {
  if(typeof document==='undefined')return resolveTheme(theme);
  const docRoot=document.documentElement;
  if(VALID_THEMES.has(theme)){
    docRoot.dataset.theme=theme;
    if(persist){
      try{localStorage.setItem(THEME_KEY,theme);}catch{/* private browsing */}
    }
  }else if(theme==='system'||theme==null||theme===''){
    delete docRoot.dataset.theme;
    if(persist){
      try{localStorage.removeItem(THEME_KEY);}catch{/* private browsing */}
    }
  }
  const resolved=resolveTheme();
  syncThemeToggleButton();
  if(redraw&&onThemeChange&&resolved!==lastPaintedTheme)onThemeChange(resolved);
  return resolved;
}

if(typeof window!=='undefined'&&typeof document!=='undefined'){
  const params=new URLSearchParams(window.location?.search??'');
  const queryTheme=params.get('theme');
  const nativeWebView=Boolean(window.webkit?.messageHandlers?.atlas);
  if(nativeWebView){
    document.documentElement.classList.add('native');
    document.body?.classList.add('native');
  }
  if(VALID_THEMES.has(queryTheme)){
    document.documentElement.dataset.theme=queryTheme;
  }else if(!nativeWebView&&!VALID_THEMES.has(document.documentElement.dataset.theme)){
    try{
      const stored=localStorage.getItem(THEME_KEY);
      if(VALID_THEMES.has(stored))document.documentElement.dataset.theme=stored;
    }catch{/* private browsing */}
  }
  window.atlasSetTheme=theme=>setAtlasTheme(theme,{persist:false,redraw:true});
  if(typeof window.matchMedia==='function'){
    const mq=window.matchMedia('(prefers-color-scheme: light)');
    const onSystemChange=()=>{
      if(!VALID_THEMES.has(document.documentElement.dataset.theme)){
        syncThemeToggleButton();
        const resolved=resolveTheme();
        if(onThemeChange&&resolved!==lastPaintedTheme)onThemeChange(resolved);
      }
    };
    mq.addEventListener?.('change',onSystemChange);
  }
  window.addEventListener('storage',e=>{
    if(e.key!==THEME_KEY||document.documentElement.classList.contains('native'))return;
    setAtlasTheme(VALID_THEMES.has(e.newValue)?e.newValue:'system',{persist:false,redraw:true});
  });
}
const localDate=d=>[d.getFullYear(),d.getMonth()+1,d.getDate()].map(n=>String(n).padStart(2,'0')).join('-');
// Records are kept by UTC day, so in the evening west of Greenwich the newest
// one already carries tomorrow's date. Your own usage is read by the calendar
// on the wall: no day after today here, and what was recorded under one counts
// as today. East of Greenwich a new day waits for its first UTC hour, or each
// morning would begin with an empty one.
export function ownDay(now) {
  const local=localDate(new Date(now));
  return local<day(now)?local:day(now);
}
export function ownDays(data,today) {
  const fold=d=>d>today?today:d;
  const dated=list=>list?.some(x=>x.date>today)?list.map(x=>x.date>today?{...x,date:today}:x):list;
  return {...data,ownDay:today,rows:dated(data.rows),
    ...(data.retainedDates&&{retainedDates:[...new Set(data.retainedDates.map(fold))]})};
}
export function rangeFor(id,now,from,to) {
  const today=day(now), midnight=Date.parse(today), month=today.slice(0,7)+'-01';
  const monday=midnight-((new Date(midnight).getUTCDay()+6)%7)*unit;
  const prev=day(Date.parse(month)-unit);
  const ranges={
    today:[today,today], yesterday:[day(midnight-unit),day(midnight-unit)],
    week:[day(monday),today], lastWeek:[day(monday-7*unit),day(monday-unit)],
    seven:[day(midnight-6*unit),today], thirty:[day(midnight-29*unit),today],
    month:[month,today], previous:[prev.slice(0,7)+'-01',prev],
    year:[today.slice(0,4)+'-01-01',today], all:['1970-01-01',today], custom:[from,to],
  };
  const [start,end]=ranges[id]??[];
  if(![start,end].every(d=>/^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && day(Date.parse(d))===d)
      || start>end || end>today) return null;
  const key=id==='all'?'all':['month','previous'].includes(id)?start.slice(0,7):
    start===end?start:start+'..'+end;
  return {id,start,end,key};
}
export function countRows(data,r) {
  const models=new Map(),agents=new Map(),days=new Map();
  const add=(map,k,n)=>map.set(k,(map.get(k)??0)+n);
  const within=d=>d>=r.start && d<=r.end;
  for(const row of data.rows) if(within(row.date)){
    add(models,row.model,row.total);
    add(agents,row.source,row.total);
    if(!data.utc&&row.total>0) add(days,row.date,row.total);
  }
  if(data.utc) for(const [d,n] of Object.entries(data.utc)) if(within(d)) add(days,d,n);
  const ordered=[...days].sort(([a],[b])=>a.localeCompare(b));
  const total=ordered.reduce((sum,[,n])=>sum+n,0);
  const list=map=>[...map].map(([name,value])=>({name,value})).sort((a,b)=>b.value-a.value);
  return {models:list(models),agents:list(agents),days:ordered,total};
}

const by=id=>document.getElementById(id);
const num=n=>n.toLocaleString('en-US');
// A benchmark score as its source means it: published fractions carry binary noise.
const benchScore=n=>String(Number(n.toFixed(4)));
const capacity=n=>n?short(n):'—';
function el(parent,tag,text,cls) {
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=written(text);
  if(cls)node.className=cls;
  parent.append(node);return node;
}
const div=(p,c)=>el(p,'div',undefined,c);
function btn(p,label,click,cls) {
  const b=el(p,'button',label,cls);b.type='button';b.onclick=click;return b;
}
function select(p,items,current,change) {
  const box=el(p,'select');
  for(const [id,name] of items)el(box,'option',name).value=id;
  box.value=current;
  box.onchange=()=>change(box.value);
  return box;
}
function modal(title) {
  const dlg=document.querySelector('dialog'),body=dlg.querySelector('article');
  by('subject').textContent=written(title);body.replaceChildren();
  dlg.setAttribute('aria-labelledby','subject');
  if(!dlg.open)dlg.showModal();
  dlg.scrollTop=0;
  return body;
}
function ribbon(canvas,seed) {
  const c=canvas.getContext('2d'),palette=themePalette();
  canvas.width=960;canvas.height=540;
  c.translate(475,264);c.rotate(-0.34);c.scale(1.25,.96);
  const gradient=c.createLinearGradient(-268,-190,258,225);
  palette.ribbon.forEach((color,i)=>gradient.addColorStop(i/4,color));
  c.strokeStyle=gradient;
  for(let i=0;i<88;i++){
    const f=i/87;
    c.beginPath();
    for(let j=0;j<=240;j++){
      const a=j*Math.PI/120;
      const r=172+55*Math.sin(a*seed+f*3)+27*Math.cos(a*2-f*6);
      c.lineTo(r*Math.cos(a+.65*f),r*Math.sin(a+.65*f)*.85+52*Math.sin(2*a+4*f));
    }
    c.globalAlpha=palette.ribbonAlphaBase+palette.ribbonAlphaAmp*Math.pow(Math.cos(6*f),2);
    c.lineWidth=i%11===0?2.1:1.1;c.stroke();
  }
}
function chart(p,days,t){
  if(!days.length) return;
  const g=div(p,'block');
  const top=div(g,'line');
  el(top,'h3',t('Daily tokens','每日用量'));
  const label=el(top,'small');
  const canvas=el(g,'canvas',undefined,'chart');
  canvas.width=1440;canvas.height=246;
  const c=canvas.getContext('2d'),palette=themePalette();
  if(palette.chartGrid){
    c.fillStyle=palette.chartGrid;
    for(let y=24;y<=244;y+=55)c.fillRect(0,y,1440,1.5);
  }
  const peak=days.reduce((a,b)=>a[1]>=b[1]?a:b);
  const first=Date.parse(days[0][0]);
  const span=1+(Date.parse(days.at(-1)[0])-first)/unit;
  const step=1440/span;
  const color=c.createLinearGradient(0,0,0,245);
  color.addColorStop(0,palette.chartTop);color.addColorStop(1,palette.chartBottom);
  c.fillStyle=color;
  const map=new Map(days);
  for(const [d,n] of days){
    const h=Math.max(2,n/Math.max(1,peak[1])*235);
    const w=Math.min(90,Math.max(1,step*.76));
    c.fillRect(((Date.parse(d)-first)/unit+.5)*step-w/2,244-h,w,h);
  }
  const reset=()=>label.textContent=written(t('Peak ','峰值 ')+peak[0]+'   ·   '+num(peak[1]));
  reset();
  canvas.onpointermove=e=>{
    const d=day(first+Math.min(span-1,Math.max(0,Math.floor(e.offsetX/canvas.clientWidth*span)))*unit);
    label.textContent=written(d+'   ·   '+(map.has(d)?num(map.get(d)):t('No record','无记录')));
  };
  canvas.onpointerleave=reset;
  const axis=div(g,'line axis');el(axis,'small',days[0][0]);el(axis,'small',days.at(-1)[0]);
}
function hero(label,value,note,stats=[],seed=4) {
  const h=by('hero');h.replaceChildren();
  const art=el(h,'canvas');art.setAttribute('aria-hidden','true');
  ribbon(art,seed);el(h,'div',label,'eyebrow');
  el(h,'h1',value);el(h,'p',note);
  const strip=div(h,'strip');
  for(const [k,v] of stats){const cell=div(strip,'metric');el(cell,'small',k);el(cell,'b',v);}
}
// Portraits load one after another. After three that GitHub does not deliver the
// rest are left alone, and `failed`, which the list sets, says so.
function portraits(service){
  const cache=new Map();
  let enabled=false,queue=Promise.resolve(),failures=0;
  const ui={icon,toggle(){enabled=!enabled;failures=0;return enabled;},on:()=>enabled,failed(){}};
  function icon(parent,r){
    const tile=el(parent,'span',undefined,'portrait');
    const seed=Array.from(r.name).reduce((n,ch)=>(n*31+ch.codePointAt(0))>>>0,0);
    tile.style.setProperty('--h',String(160+seed%118));
    tile.textContent=r.name.slice(1,3).toUpperCase();
    if(!enabled||!r.avatar||!/^\d{1,16}$/.test(r.avatar))return;
    const observer=new IntersectionObserver(([entry])=>{
      if(!entry.isIntersecting)return;
      observer.disconnect();
      queue=queue.then(async()=>{
        if(!tile.isConnected||!enabled||failures>=3)return;
        if(!cache.has(r.avatar)){
          let loaded;
          try{loaded=await service.avatar(r.avatar);}
          catch{if(++failures===3)ui.failed();return;}
          if(cache.size>=150)cache.delete(cache.keys().next().value);
          cache.set(r.avatar,loaded);
        }
        const url=cache.get(r.avatar);
        if(enabled&&typeof url==='string'&&/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url)){
          const image=el(tile,'img');image.alt='';image.src=url;image.onerror=()=>image.remove();
        }
      });
    });
    observer.observe(tile);
  }
  return ui;
}
// Rebuilding a block removes the control that holds the keyboard focus, and
// the focus falls to the page. Call this before rebuilding: the function it
// returns gives the focus to the control that reads the same afterwards, or
// that stands in the same place.
function holdFocus(...blocks){
  const controls=block=>[...block.querySelectorAll('button,select,input,a[href],summary')];
  const held=document.activeElement,block=blocks.find(b=>b.contains(held));
  if(!block)return ()=>{};
  const at=controls(block).indexOf(held);
  return ()=>{
    const now=controls(block),same=x=>x?.tagName===held.tagName&&x.textContent===held.textContent;
    const next=same(now[at])?now[at]:now.find(same)??now[at];
    if(next&&!next.disabled)next.focus({preventScroll:true});
  };
}
// The place of every entry of a board and the sum its shares are taken from.
// Ties share a place. A trial row (`mine`) is a guess laid beside the board:
// it takes no place from the others and adds nothing to the shares.
export function boardPlaces(rows){
  const data=rows.filter(x=>!x.mine),places=new Map();
  let position=1;
  data.forEach((x,i)=>{
    if(i&&data[i-1].value!==x.value)position=i+1;
    places.set(x,x.place??position);
  });
  return {data,places,total:data.reduce((s,x)=>s+x.value,0)};
}
// A local sort is a view of the selected sample. Keep the original positions,
// including ties and filtered-out accounts. Never add the trial score to shares.
// The reader's own entry on a board (`self`) is lit like the trial row and pinned
// to the page, but ranked and shared like any other.
function standingsGrid(parent,items,t,kind,state={},universe=items){
  if(!items.length)return;
  const names={humans:t('Account','账号'),models:t('Model','模型'),agents:t('Agent','工具'),groups:t('Circle','圈子')};
  const {data,places:original,total}=boardPlaces(universe);
  const hasCost=data.some(x=>Number.isFinite(x.cost)),hasUsers=data.some(x=>Number.isFinite(x.users));
  const extra=hasUsers?'users':hasCost?'cost':'';

  const block=div(parent,'standings'+(extra?' extended':''));
  const limit=20;
  function draw(scroll=false){
    const refocus=holdFocus(block);
    block.replaceChildren();
    const head=div(block,'scoreRow scoreHead');
    const sort=state.sort===extra&&extra?extra:'value';
    const toggle=(key,label)=>{
      const b=btn(head,label+(key===sort?' ↓':''),()=>{state.sort=key;state.page=0;draw();});
      b.setAttribute('aria-pressed',key===sort);
    };
    el(head,'span','#');el(head,'span',names[kind]);
    el(head,'span',t('Share of list','榜内占比'),'portion');
    if(extra)toggle(extra,hasUsers?t('Contributors','参与人数'):t('Est. cost','估算费用'));
    toggle('value',t('Tokens','Tokens'));
    const list=sort==='value'?items:[...items].sort((a,b)=>(b[sort]??-1)-(a[sort]??-1));
    const pages=Math.ceil(list.length/limit),page=Math.min(state.page||0,pages-1);
    const shown=list.slice(page*limit,(page+1)*limit);
    const mine=items.find(x=>x.mine||x.self);
    if(mine&&!shown.includes(mine))shown.push(mine);
    for(const x of shown){
      const rank=x.place??original.get(x);
      const line=div(block,'scoreRow'+(x.mine||x.self?' mine':''));
      const badge=el(line,'em',(x.mine?'≈':'')+rank);
      if(!x.mine&&rank<=3)badge.className='podium p'+rank;
      const title=div(line,x.portrait?'handle':'');
      x.portrait?.(title,x);
      if(x.open)btn(title,x.name+'  ›',x.open,'person');else el(title,'b',x.name);
      if(x.note)el(title,'div',x.note,'note');
      const part=div(line,'portion');
      const meter=el(part,'meter');meter.max=Math.max(1,...shown.map(row=>row.value));meter.value=x.value;
      meter.title=t('Relative to page leader','相对本页最高用量');
      el(part,'small',!total||x.mine?'—':(100*x.value/total).toFixed(2)+'%');
      if(extra)el(line,'span',Number.isFinite(x[extra])?(hasUsers?num(x.users):'$'+short(x.cost)):'—','scoreExtra');
      const score=div(line,'scoreValue');el(score,'strong',short(x.value));
      if(extra&&Number.isFinite(x[extra]))el(score,'small',hasUsers?num(x.users)+t(' users',' 人'):'$'+short(x.cost),'mobileExtra');
      el(score,'small',num(x.value));
      score.title=num(x.value);
    }
    const foot=div(block,'line pager');
    el(foot,'small',num(list.length)+(single(list.length)?t(' entry · Token rank preserved',' 条 · 保留 Token 原名次'):t(' entries · Token ranks preserved',' 条 · 保留 Token 原名次')));
    if(extra)btn(foot,sort==='value'?(hasUsers?t('Sort by people','按人数'):t('Sort by cost','按费用')):t('Tokens','Tokens'),()=>{
      state.sort=sort==='value'?extra:'value';state.page=0;draw(true);
    },'mobileSort');
    if(pages>1){
      const go=n=>{state.page=n;draw(true);};
      btn(foot,'‹',()=>go(page-1)).disabled=page===0;
      select(foot,Array.from({length:pages},(_,i)=>[String(i),(i+1)+' / '+pages]),String(page),v=>go(+v))
        .setAttribute('aria-label',t('Page','页码'));
      btn(foot,'›',()=>go(page+1)).disabled=page===pages-1;
    }
    if(scroll)block.scrollIntoView({block:'start'});
    refocus();
  }
  draw();
}

function table(p,entries,t) {
  const list=div(p,'list');
  let limit=15;
  function more(){
    list.replaceChildren();
    const max=Math.max(1,entries[0]?.value??0);
    const shown=entries.slice(0,limit);
    const mine=entries.find(r=>r.mine);
    if(mine && !shown.includes(mine))shown.push(mine);
    let place=1;
    shown.forEach((r,i)=>{
      if(i && entries[i-1]?.value!==r.value) place=i+1;
      const line=div(list,r.mine?'row mine':'row');
      el(line,'em',(r.mine?'≈':'#')+(r.place??place));
      const title=div(line);
      if(r.portrait){title.className='handle';r.portrait(title,r);}
      if(r.open)btn(title,r.name+'  ›',r.open,'person');else el(title,'b',r.name);
      if(r.note)el(title,'div',r.note,'note');
      const meter=el(line,'meter');meter.max=max;meter.value=r.value;
      el(line,'strong',short(r.value)).title=num(r.value);
    });
    if(limit<entries.length)btn(list,t('Show more','查看更多'),()=>{limit+=35;more();});
  }
  more();
}
const agents={
  ...sources,
  'antigravity-cli':'Antigravity CLI','antigravity-extension':'Antigravity Extension',
  cursor:'Cursor',grok:'Grok',zed:'Zed',
  'prime-agent':'Prime Agent',micode:'MiCode',hermes:'Hermes',pi:'Pi',vibe:'Vibe'
};
const money=n=>!Number.isFinite(n)?'—':n>=1000?'$'+short(n):'$'+n.toFixed(2);
// Each maker's own colour, for dark backgrounds and for light: the same as in
// public/brands/palette.json, which this page cannot read. A test compares them.
export const makers={
  claude:['#D97757','#D97757'],codex:['#7095FE','#7095FE'],gemini:['#3186FF','#3186FF'],grok:['#EDECEC','#26251E'],
  kimi:['#1783FF','#1783FF'],deepseek:['#4D6BFE','#4D6BFE'],zai:['#3B82F6','#2563EB'],minimax:['#F43F5E','#E11D48'],
  'qwen-code':['#615CED','#5046E5'],volcengine:['#3370FF','#2563EB'],muse:['#E8B0D1','#964D78'],opencode:['#EEEEEE','#1F1F1F'],
  'github-copilot':['#F0C96B','#B08212'],'command-code':['#10B981','#059669'],
};
const modelMakers=[
  [/claude|anthropic|(^|[-/])(opus|sonnet|haiku|fable)\b/,'claude'],[/gpt|codex|openai|(^|\/)o[1-9](-|$)/,'codex'],
  [/gemini|gemma/,'gemini'],[/grok/,'grok'],[/kimi|moonshot/,'kimi'],[/deepseek/,'deepseek'],[/glm|z-?ai\b|zhipu/,'zai'],
  [/minimax/,'minimax'],[/qwen|qwq/,'qwen-code'],[/doubao|volc|seed-/,'volcengine'],[/\bmuse\b/,'muse'],
];
const toolMakers={antigravity:'gemini','antigravity-cli':'gemini','antigravity-extension':'gemini','gemini-cli':'gemini',
  cursor:'grok','opencode-go':'opencode','opencode-local':'opencode',mcode:'minimax','claude-code':'claude','claude-fable':'claude','openai-api':'codex'};
export function makerOf(name,kind='model'){
  const id=String(name).toLowerCase();
  if(kind==='source')return Object.hasOwn(makers,id)?id:Object.hasOwn(toolMakers,id)?toolMakers[id]:null;
  return modelMakers.find(([form])=>form.test(id))?.[1]??null;
}
function blend(hex,to,part){
  const mix=[1,3,5].map(i=>Math.round(parseInt(hex.slice(i,i+2),16)*(1-part)+to*part));
  return '#'+mix.map(n=>n.toString(16).padStart(2,'0')).join('');
}
// One colour per name. A maker's first name, the largest, has its colour as it
// is; the others are lighter and darker shades of it. What has no known maker
// is grey: a colour of its own would pass for a maker's.
export function seriesColors(names,kind='model',theme=resolveTheme()){
  const light=theme==='light',used=new Map();
  return names.map(name=>{
    const maker=makerOf(name,kind),nth=used.get(maker)??0;
    used.set(maker,nth+1);
    const base=maker?makers[maker][light?1:0]:light?'#64748B':'#8A90A3';
    if(!nth)return base;
    const level=[1,3,5].reduce((sum,i)=>sum+parseInt(base.slice(i,i+2),16),0)/765;
    // Nothing is lighter than white, nor darker than black.
    if(level>.8||level<.2)return blend(base,level>.8?0:255,Math.min(.75,.22*nth));
    const lighter=nth%2===1,step=Math.floor((nth-1)/2);
    // Towards the page's own colour a shade soon gets lost.
    return blend(base,lighter?255:0,lighter===light?Math.min(.55,.36+.12*step):Math.min(.75,.38+.22*step));
  });
}
// The names of one maker side by side, the maker with the most first, so that
// its shades read as one band.
export function byMaker(names,totals,kind='model'){
  const key=name=>makerOf(name,kind)??'\n'+name,sums=new Map();
  for(const name of names)sums.set(key(name),(sums.get(key(name))??0)+(totals.get(name)??0));
  return [...names].sort((a,b)=>sums.get(key(b))-sums.get(key(a))||(key(a)<key(b)?-1:key(a)>key(b)?1:totals.get(b)-totals.get(a)));
}
function clientColor(name){
  if(makerOf(name,'source'))return seriesColors([name],'source')[0];
  const palette=themePalette().clients;
  const hash=Array.from(String(name)).reduce((n,ch)=>(n*31+ch.codePointAt(0))>>>0,0);
  return palette[hash%palette.length];
}
// "3 hr. ago", "il y a 3 h", "3小时前": every language puts the number where it belongs.
function relativeAgo(iso,t){
  const hours=Math.floor(Math.max(0,Date.now()-Date.parse(iso))/3600000);
  if(hours<1)return t('just now','刚刚');
  const ago=new Intl.RelativeTimeFormat(document.documentElement.lang,{style:'short',numberingSystem:'latn'});
  return hours<24?ago.format(-hours,'hour'):ago.format(-Math.floor(hours/24),'day');
}
// The app's web view opens no other page, so there an address stays text to copy.
function linkText(p,url){
  if(typeof url!=='string' || !url.startsWith('https://'))return;
  if(document.body.classList.contains('native')){el(p,'p',url,'source');return;}
  const link=el(el(p,'p',undefined,'source'),'a',url.slice(8));
  link.href=url;link.target='_blank';link.rel='noopener noreferrer';
}
function matrix(host,columns,rows,open,t){
  const controls=div(host,'tools'),search=el(controls,'input'),count=el(controls,'small');
  search.type='search';search.placeholder=t('Filter models','筛选模型');
  const wrap=div(host,'matrix'),table=el(wrap,'table'),head=el(el(table,'thead'),'tr'),body=el(table,'tbody');
  let sort=1,desc=true,limit=25;
  const buttons=columns.map(([,label],i)=>{
    const cell=el(head,'th');cell.scope='col';
    return btn(cell,label,()=>{desc=sort===i?!desc:i!==0;sort=i;draw();});
  });
  function draw(){
    const key=columns[sort][0];
    const visible=rows.filter(x=>x.name.toLowerCase().includes(search.value.trim().toLowerCase()));
    visible.sort((a,b)=>{
      const u=a[key],v=b[key];
      if(u==null||v==null)return Number(u==null)-Number(v==null);
      return (desc?-1:1)*(typeof u==='string'?u.localeCompare(v):u-v);
    });
    buttons.forEach((b,i)=>{
      b.textContent=columns[i][1]+(i===sort?desc?' ↓':' ↑':'');
      b.parentElement.setAttribute('aria-sort',i===sort?(desc?'descending':'ascending'):'none');
    });
    const one=single(visible.length);
    count.textContent=visible.length+(one?t(' model',' 个模型'):t(' models',' 个模型'));
    body.replaceChildren();
    for(const x of visible.slice(0,limit)){
      const tr=el(body,'tr');
      columns.forEach(([id,,format],i)=>{
        const td=el(tr,'td'),value=x[id];
        if(!i){btn(td,value,()=>open(x),'person');return;}
        td.textContent=written(value==null?'—':format?format(value):String(value));
        if(typeof value==='number')td.title=value.toLocaleString('en-US',{maximumFractionDigits:20});
      });
    }
    if(limit<visible.length){
      const td=el(el(body,'tr'),'td');td.colSpan=columns.length;
      btn(td,t('More','更多'),()=>{limit+=50;draw();});
    }
  }
  search.oninput=()=>{limit=25;draw();};draw();
}

function modelGrid(root,db,model,t){
  const panel=div(root,'block');
  const controls=div(panel,'tools'),host=div(panel);
  const money=v=>'$'+v,yes=v=>v?t('Yes','支持'):t('No','不支持');
  const rows=db.models.map(m=>{
    const best=m.offerings.filter(x=>Number.isFinite(x.input)).sort((a,b)=>a.input-b.input)[0];
    return {...m,...best,offers:m.offerings.length,original:m};
  });
  const groups=[
    [['context',t('Context','上下文'),short],['maxOutput',t('Output','输出'),short],['reasoning',t('Reasoning','推理'),yes],['toolCall',t('Tools','工具'),yes],['openWeights',t('Open','开放权重'),yes],['releaseDate',t('Release','发布')]],
    [['offers',t('Offers','报价数')],['provider',t('Provider','服务商')],['input',t('Input','输入'),money],['output',t('Output','输出'),money],['cacheRead',t('Read','缓存读'),money],['cacheWrite',t('Write','缓存写'),money]]
  ];
  const benchmarks=db.benchmarks.map((b,i)=>{
    const hits=new Map();
    for(const run of b.results)if(run.modelKey&&Number.isFinite(run.score))hits.set(run.modelKey,Math.max(hits.get(run.modelKey)??-Infinity,run.score));
    for(const x of rows)x['score'+i]=hits.get(x.modelKey);
    return ['score'+i,b.name==='Epoch Capabilities Index'?'ECI':b.name,benchScore];
  });
  groups.push(benchmarks);
  const titles=t(['Capability','Pricing','Benchmark scores'],['能力','价格','基准得分']);
  const buttons=titles.map((label,i)=>btn(controls,label,()=>show(i)));
  function show(i){
    host.replaceChildren();
    buttons.forEach((b,j)=>b.setAttribute('aria-pressed',j===i));
    el(host,'p',[t('Select a model for all offers.','点击模型可查看所有报价。'),t('USD per million tokens. One offer per model, lowest listed input price.','美元 / 百万 Token。各行展示输入价最低的同一份报价。'),t('Highest reported run per benchmark. Conditions vary. Open a model for run details.','每项取已收录的最高分，测试条件不同。点击模型查看详情。')][i]);
    matrix(host,[['name',t('Model','模型')],...groups[i]],rows,x=>model(x.original),t);
  }
  show(0);
}

// One local snapshot per frame. Never send a model name to a lookup service.
// Share a pending read, but let the next action retry a failed one.
export function catalogReader(load){
  let pending;
  return ()=>pending??=Promise.resolve().then(()=>typeof load==='function'?load():load)
    .catch(error=>{pending=undefined;throw error;});
}

export function catalogModel(db,name){
  const key=name.toLowerCase().trim();
  const alias=Object.hasOwn(MODEL_ALIASES,key)?MODEL_ALIASES[key]:key;
  return db.models.find(m=>m.modelKey===key)??db.models.find(m=>m.modelKey===alias||m.name.toLowerCase()===key);
}

function withCatalog(parent,readCatalog,t,draw){
  const slot=div(parent,'stack');
  async function load(){
    slot.replaceChildren();
    el(slot,'small',t('Loading…','加载中…')).setAttribute('role','status');
    let db;
    try{ db=await readCatalog(); }
    catch{
      slot.replaceChildren();
      const row=div(slot,'tools');
      el(row,'small',t('Catalog unavailable.','模型库暂不可用。'));
      btn(row,t('Try again','重试'),load);
      return;
    }
    if(!slot.isConnected)return;
    slot.replaceChildren();
    draw(slot,db);
  }
  void load();
}

function modelSummary(box,m,t){
  el(box,'h3',t('Context','上下文')+' '+capacity(m.context)+' · '+t('Output','输出')+' '+capacity(m.maxOutput));
  const features=[m.reasoning&&t('Reasoning','推理'),m.toolCall&&t('Tool calling','工具调用'),m.openWeights&&t('Open weights','开放权重')].filter(Boolean);
  if(features.length)el(box,'small',features.join(' · '));
}

// The offline report's standard rates may exist even for newer models that
// have no catalog entry. Keep their source separate from the dated offers.
function modelRates(box,db,name,t){
  const model=catalogModel(db,name);
  if(model)modelSummary(box,model,t);
  else el(box,'small',t('No matching model in this snapshot.','此快照未收录该模型。'));
  const standard=rates.get(name.toLowerCase());
  const offer=model?.offerings[0];
  if(!standard&&!offer)return model?.modelKey;
  const [input,read,output,write]=standard??[offer.input,offer.cacheRead,offer.output,offer.cacheWrite];
  el(box,'small',(standard?'BurnBoard':offer.provider+' · '+db.pricesAt.slice(0,10))+' · '+t('Price sheet · USD per million','价目表 · 美元 / 百万 Token'));
  const row=div(box,'model-rates');
  const labels=t(['Input','Output','Cache read','Cache write'],['输入','输出','缓存读取','缓存写入']);
  [input,output,read,standard&&!write?null:write].forEach((value,i)=>{
    const cell=div(row);
    el(cell,'small',labels[i]);el(cell,'b',value==null?'—':'$'+value);
  });
  return model?.modelKey;
}

function openCatalog(readCatalog,t,name){
  // A separate native dialog preserves the usage drill-down and its focus.
  const dialog=el(document.body,'dialog',undefined,'catalog-dialog');
  const heading=div(dialog,'line'),title=t('Model catalog','模型库');
  el(heading,'strong',title);
  dialog.setAttribute('aria-label',title);
  btn(heading,'×',()=>dialog.close()).setAttribute('aria-label',t('Close','关闭'));
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();
  withCatalog(dialog,readCatalog,t,(root,db)=>library(root,db,t,name));
}

function library(panel,db,t,selected){
  const tabs=['models','benchmarks','matrix'];
  const labels=[t('Model catalog','模型库'),t('Benchmarks','基准测试'),t('Model matrix','模型数据表')];
  const root=div(panel,'stack'),detail=div(panel,'stack');
  const dialog=panel.closest('dialog');
  detail.hidden=true;
  let previous,offset;
  function back(){
    root.hidden=false;detail.hidden=true;dialog.scrollTop=offset;
    previous?.focus({preventScroll:true});
  }
  function page(title){
    previous=document.activeElement;offset=dialog.scrollTop;
    root.hidden=true;detail.hidden=false;detail.replaceChildren();dialog.scrollTop=0;
    const bar=div(detail,'tools');
    btn(bar,t('‹ Back','‹ 返回'),back).focus();
    el(bar,'h2',title);
    return detail;
  }
  el(root,'small',db.models.length+' '+t('models','个模型')+' · '+t('Benchmarks','基准')+' '+db.benchmarks.length+' · '+t('Price snapshot','价格快照')+' '+db.pricesAt.slice(0,10));
  el(root,'p',t('List prices in USD per million tokens. Check the snapshot date.','每百万 Token 的美元标价，注意快照日期。'));
  const tools=div(root,'tools'),filter=div(root,'tools'),grid=div(root,'grid');
  const input=el(filter,'input');input.type='search';input.placeholder=t('Search names or keywords','搜索名称或关键词');
  const options=div(filter,'tools');
  let tab,items,limit,compare=[];
  const compareBar=div(root,'tools');
  root.insertBefore(compareBar,grid);
  function prices(p,m){
    if(!m.offerings.length)return;
    el(p,'small',t('Price snapshot','价格快照')+' · '+db.pricesAt.slice(0,10)+' · USD / 1M');
    const table=el(p,'table',undefined,'catalog-offers');
    table.setAttribute('aria-label',t('Provider · Input / Output / Cache read / Cache write','服务商 · 输入 / 输出 / 缓存读取 / 缓存写入'));
    const header=el(el(table,'thead'),'tr');
    for(const label of t(['Provider','Input','Output','Cache read','Cache write'],['服务商','输入','输出','缓存读取','缓存写入']))el(header,'th',label).scope='col';
    const body=el(table,'tbody');
    for(const o of m.offerings){
      const row=el(body,'tr');
      el(row,'th',o.provider).scope='row';
      for(const n of [o.input,o.output,o.cacheRead,o.cacheWrite])el(row,'td',n==null?'—':'$'+n);
    }
  }
  function scores(p,m){
    const rows=[];
    for(const b of db.benchmarks){
      const hits=b.results.filter(r=>r.modelKey===m.modelKey);
      if(hits.length)rows.push(b.name+' · '+b.date+' · '+hits.map(x=>[benchScore(x.score),x.effort,x.agent].filter(v=>v!=null).join(' ')).join(' / '));
    }
    if(!rows.length)return;
    const details=el(p,'details',undefined,'catalog-scores');
    el(details,'summary',t('Benchmarks','基准测试')+' · '+rows.length);
    rows.forEach(row=>el(details,'p',row));
  }
  function compareTools(){
    compareBar.replaceChildren();
    for(const m of compare)btn(compareBar,m.name+' ×',()=>{compare=compare.filter(x=>x!==m);compareTools();});
    if(compare.length>1)btn(compareBar,t('Compare','对比'),()=>{
      const p=page(t('Model comparison','模型对比'));
      for(const m of compare){el(p,'h2',m.name);modelSummary(p,m,t);prices(p,m);scores(p,m);}
    },'primary');
  }
  function model(m){
    const p=page(m.name);
    el(p,'p',m.modelKey+' · '+(m.releaseDate??'—'));
    modelSummary(p,m,t);
    btn(p,t('Add to comparison (up to 3)','加入对比（最多 3 个）'),()=>{
      if(!compare.includes(m) && compare.length<3)compare.push(m);
      compareTools();back();
      if(!filter.hidden)input.focus();
    }).disabled=compare.length>=3 || compare.includes(m);
    prices(p,m);scores(p,m);
  }
  function draw(){
    grid.replaceChildren();
    const needle=input.value.trim().toLowerCase();
    const hits=items.filter(([name,kicker,desc,,key])=>[name,kicker,desc,key].join(' ').toLowerCase().includes(needle));
    for(const [name,kicker,desc,open] of hits.slice(0,limit)){
      const card=btn(grid,'',open,'item');
      el(card,'small',kicker,'eyebrow');el(card,'b',name);el(card,'p',desc);
    }
    if(!hits.length)el(grid,'p',t('No matches','没有匹配项'));
    if(hits.length>limit)btn(grid,t('More','更多')+' · '+(hits.length-limit),()=>{limit+=30;draw();});
  }
  function change(key){
    tab=key;limit=24;options.replaceChildren();input.value='';
    [...tools.children].forEach((b,i)=>b.setAttribute('aria-pressed',tabs[i]===tab));
    filter.hidden=tab==='matrix';
    if(tab==='matrix'){
      grid.replaceChildren();modelGrid(grid,db,model,t);return;
    }
    if(tab==='models'){
      let capability='';
      const update=order=>{
        const rows=db.models.filter(m=>!capability||m[capability]===true);
        if(order==='context')rows.sort((a,b)=>b.context-a.context);
        else rows.sort((a,b)=>(b.releaseDate??'').localeCompare(a.releaseDate??''));
        items=rows.map(m=>[m.name,m.releaseDate??m.modelKey,
          capacity(m.context)+' '+t('context','上下文')+' · '+m.offerings.length+' '+(single(m.offerings.length)?t('offer','种报价'):t('offers','种报价'))+' · '+(m.offerings[0]?.provider??''),()=>model(m),m.modelKey]);
        draw();
      };
      const sort=select(options,[['new',t('Newest','最新')],['context',t('Context size','上下文长度')]] ,'new',update);
      sort.setAttribute('aria-label',t('Sort by','排序方式'));
      select(options,[['',t('All capabilities','全部能力')],['reasoning',t('Reasoning','推理')],['toolCall',t('Tool calling','工具调用')],['openWeights',t('Open weights','开放权重')]],'',v=>{capability=v;limit=24;update(sort.value);}).setAttribute('aria-label',t('Capability','能力'));
      update('new');
    }else if(tab==='benchmarks'){
      const update=key=>{
        const b=db.benchmarks.find(x=>x.id===key);
        items=b.results.map(r=>[r.name,b.source+' · '+b.date,[benchScore(r.score),r.effort,r.agent].filter(x=>x!=null).join(' · '),()=>{
          const p=page(b.name);el(p,'b',r.name+' · '+benchScore(r.score));el(p,'p',[r.modelKey,r.mapping,b.date].filter(Boolean).join(' / '));b.urls.forEach(u=>linkText(p,u));
        },r.modelKey]);draw();
      };
      select(options,db.benchmarks.map(b=>[b.id,b.name]),db.benchmarks[0].id,update).setAttribute('aria-label',t('Benchmark','基准测试'));update(db.benchmarks[0].id);
    }
    draw();
  }
  tabs.forEach((id,i)=>btn(tools,labels[i],()=>change(id)));
  input.oninput=()=>{limit=24;draw();};
  change(tabs[0]);
  if(selected){
    const match=catalogModel(db,selected);
    if(match)model(match);
    else modelRates(page(selected),db,selected,t);
  }
}

// The contribution total is authoritative. Never add client or model splits to it.
export function publicDays(input) {
  if(!input||!Array.isArray(input.contributions))throw Error();
  const rows=[],utc={},mix=[],seen=new Set();
  for(const d of input.contributions){
    if(!d||typeof d!=='object'||typeof d.date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(d.date)||
       !Number.isFinite(Date.parse(d.date))||day(Date.parse(d.date))!==d.date||seen.has(d.date))throw Error();
    seen.add(d.date);
    const total=d.totals?.tokens;
    if(!Number.isSafeInteger(total)||total<0)throw Error();
    if(!total)continue;
    utc[d.date]=total;
    const b=d.tokenBreakdown??{};
    // Some public days have a zero placeholder despite populated client counts.
    const clients=Array.isArray(d.clients)?d.clients:[];
    const messages=Number.isSafeInteger(d.totals.messages)&&d.totals.messages>0?d.totals.messages:
      clients.length&&clients.every(x=>x&&Number.isSafeInteger(x.messages)&&x.messages>=0)
        ?clients.reduce((sum,x)=>sum+x.messages,0):undefined;
    const dayCost=Number.isFinite(d.totals.cost)&&d.totals.cost>=0?d.totals.cost:undefined;
    mix.push({date:d.date,total,cost:dayCost,messages,input:b.input,cache:b.cacheRead,output:b.output,write:b.cacheWrite,reasoning:b.reasoning,exclusive:true});
    for(const c of clients){
      if(!c||typeof c!=='object')continue;
      for(const [model,m] of Object.entries(c.models??{})){
        if(m&&typeof m==='object'&&Number.isSafeInteger(m.tokens)&&m.tokens>0)rows.push({date:d.date,model,source:String(c.client),total:m.tokens,
          messages:Number.isSafeInteger(m.messages)&&m.messages>=0?m.messages:undefined,
          cost:Number.isFinite(m.cost)&&m.cost>=0?m.cost:undefined,
          input:m.input,cache:m.cacheRead,write:m.cacheWrite,output:m.output,reasoning:m.reasoning,exclusive:true});
      }
    }
  }
  return {rows,utc,mix,name:input.user?.displayName,username:input.user?.username,avatarId:input.user?.avatarId??null,
    joined:input.user?.createdAt,updated:input.updatedAt,stats:input.stats??null,
    clients:Array.isArray(input.clients)?input.clients:[],modelsList:Array.isArray(input.models)?input.models:[],
    mcpServers:Array.isArray(input.mcpServers)?input.mcpServers:[],modelUsage:Array.isArray(input.modelUsage)?input.modelUsage:[],
    devices:Array.isArray(input.devices)?input.devices:[],dateRange:input.dateRange??null,chartRange:input.chartRange??null,
    sessions:input.stats?.sessionCount,submissions:input.stats?.submissionCount,lifetimeRank:input.user?.rank};
}
// Public contributions report five disjoint buckets. Local reasoning is a
// subset of output. Missing reasoning stays in reported output, never in input.
export function breakdown(rows,r,expected){
  const parts=[0,0,0,0,0];
  let count=0,known=0;
  for(const x of rows){
    if(x.date<r.start||x.date>r.end||!x.total)continue;
    const reason=x.reasoning??0;
    if(x.reasoning!=null)known++;
    const output=x.output-(x.exclusive?0:reason);
    const input=x.input??(x.total-x.cache-x.write-output-reason);
    const split=[input,output,x.cache,x.write,reason];
    if(x.output==null||split.some(n=>!Number.isSafeInteger(n)||n<0)||split.reduce((a,b)=>a+b)!==x.total)return;
    split.forEach((v,i)=>parts[i]+=v);count++;
  }
  if(!count||parts.reduce((a,b)=>a+b)!==expected)return;
  return {parts,complete:known===count,known:known>0};
}
const rate=(v,n)=>n?(v/n*100).toFixed(1)+'%':'—';
const sourceName=s=>Object.hasOwn(agents,s)?agents[s]:s;
// A moment, unlike a day of records, is told by the clock here.
const stamp=d=>d&&Number.isFinite(+new Date(d))?localDate(new Date(d))+' '+new Date(d).toTimeString().slice(0,5):'—';
const amount=(n,metric)=>metric==='cost'?'$'+short(n):short(n);
const messageWord=(count,t)=>single(count)?t(' message',' 条消息'):t(' messages',' 条消息');
export function achievements(s){
  let best=0,run=0,last=-Infinity,peak=0;
  for(const [d,n] of s.days){
    if(!n)continue;
    run=Date.parse(d)-last===unit?run+1:1;best=Math.max(best,run);last=Date.parse(d);peak=Math.max(peak,n);
  }
  return {peak,best,items:[[s.total,1e6],[s.models.filter(x=>x.name!=='other').length,3],[s.agents.length,3],[peak,1e8],[best,7],[s.total,1e10]]};
}
function medals(root,s,t,full,input,r){
  const sourceRows=input?.rows?.length
    ?input.rows
    :s.days.map(([date,total])=>({date,total,source:'other',model:'other'}));
  const computed=computeAwards(sourceRows,r??'all');
  const text=achievementWords(t);
  const tierNames=cardWords(t).tiers;
  const wrap=div(root,'block honors'),line=div(wrap,'line');
  el(line,'h3',t('Achievements','成就收藏'));
  const summaryParts=[computed.unlockedCount+' / '+computed.totalCount];
  if(computed.level>0)summaryParts.push('LV '+computed.level+' '+formatTierLabel(tierNames[computed.level-1],computed.periodTotal));
  if(computed.lifetimeTotal>computed.periodTotal&&computed.lifetimeLevel>0){
    summaryParts.push(text.allTime+' '+short(computed.lifetimeTotal));
  }
  el(line,'small',summaryParts.join(' · '));

  let active='all';
  let expanded=full;
  const controls=div(wrap,'tools');
  const group=div(wrap,full?'medals large':'medals');
  const moreHost=div(wrap,'tools');

  function paintMedals(){
    for(const b of controls.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.filter===active));
    group.replaceChildren();
    moreHost.replaceChildren();
    const filtered=computed.achievements.filter(item=>matchesFilter(item,active));
    if(!filtered.length){
      el(group,'small',text.emptyUnlocked);
      return;
    }
    const visible=expanded?filtered:filtered.slice(0,12);
    visible.forEach(item=>{
      const info=text.badges[item.id]??{title:item.title,goal:item.goal};
      const pct=Math.floor(item.progress*100);
      const b=btn(group,'',()=>{
        const panel=modal(info.title);
        const detail=div(panel,'medal-detail');
        detail.dataset.rarity=item.rarity;
        const stage=div(detail,'medal-stage');
        stage.append(medalIcon(item.id,item.earned,384));
        const hint=el(stage,'small',t('Drag or use arrow keys to rotate','拖动或按方向键旋转'));
        hint.hidden=true;
        void inspectMedal(stage,item.id,hint);
        el(detail,'h2',(item.earned?t('Unlocked','已解锁'):t('In progress','尚未解锁'))+' · '+text.rarities[item.rarity]);
        el(detail,'p',info.goal+(item.earnedDate?' · '+item.earnedDate:''));
        const meter=el(detail,'meter');meter.max=100;meter.value=Math.round(item.progress*100);
        meter.setAttribute('aria-label',info.title);
        if(!item.earned&&item.target>0&&item.current<item.target){
          const rem=Math.max(0,item.target-item.current);
          el(detail,'strong',t('Remaining ','还差 ')+(item.target>=1e6?num(Math.round(rem)):num(Math.ceil(rem))));
        }
      },item.earned?'medal':'medal locked');
      b.dataset.rarity=item.rarity;
      b.dataset.id=item.id;
      b.setAttribute('aria-label',written([info.title,text.rarities[item.rarity],item.earned?t('Unlocked','已解锁'):pct+'%',info.goal].join(' · ')));
      const art=div(b,'medal-art');
      art.append(medalIcon(item.id,item.earned));
      el(b,'b',info.title);
      el(b,'small',item.earned?(item.earnedDate||info.goal):pct+'%');
      b.title=written(info.goal+' · '+text.rarities[item.rarity]+' · '+pct+'%');
    });
    if(!expanded&&filtered.length>12){
      btn(moreHost,t('Show more','查看更多')+' ('+filtered.length+')',()=>{expanded=true;paintMedals();});
    }
  }

  for(const key of CATEGORY_FILTERS){
    const b=btn(controls,text.filters[key],()=>{active=key;paintMedals();});
    b.dataset.filter=key;
  }
  paintMedals();
}
function statsLine(parent,items){
  const strip=div(parent,'strip');
  for(const [name,val,sub] of items){
    const cell=div(strip,'metric');el(cell,'small',name);el(cell,'b',val);
    if(sub)el(cell,'small',sub);
  }
}
function periodLabel(r,first,language,own){
  const zone=own?'':' · UTC';
  // Latin digits everywhere: the totals beside the date have them too.
  const write=(date,options)=>new Date(date).toLocaleDateString(language,{...options,timeZone:'UTC',numberingSystem:'latn'});
  if(['month','previous'].includes(r.id))return write(r.start,{year:'numeric',month:'long'})+zone;
  const start=r.id==='all'?first:r.start;
  return (start===r.end?start:start+' — '+r.end)+zone;
}
function shareCard(s,r,ctx,t){
  const language=document.documentElement.lang,start=r.id==='all'?s.days[0][0]:r.start,legacy=achievements(s);
  const panel=modal(t('Share card','分享卡')),card=el(panel,'canvas',undefined,'card');
  const badgeText=achievementWords(t);
  const rich=ctx.self?computeAwards(ctx.local.rows,r):null;
  const data={
    title:ctx.self?'BurnBoard':'Tokscale / '+ctx.name,period:periodLabel(r,start,language,ctx.self&&!!ctx.local.ownDay),
    start,span:(Date.parse(r.end)-Date.parse(start))/unit+1,total:s.total,days:s.days,
    models:s.models.map(x=>({name:x.name,tokens:x.value})),
    badges:rich
      ?rich.showcase.map(item=>({...item,name:badgeText.badges[item.id]?.title??item.title}))
      :legacy.items.map(([value,goal])=>value>=goal),
    activeDays:s.days.length,run:rich?rich.longest:legacy.best,partial:ctx.self&&ctx.local.partial,
  };
  // A title is a remark about oneself: a public profile gets none.
  const words=cardWords(t),titles=ctx.self?titlesOf(ctx.local.rows,{start,end:r.end},ctx.local.ownDay??day(Date.now()),
    {completeSince:ctx.local.completeSince,race:ctx.race}).map(x=>({...titleWords(x,t,language),optional:x.optional})):[];
  // Missing logs only make a total smaller, so this holds for them too.
  const compared=ctx.self&&medianLine(s.total,data.span,r.end,t,language);
  const report=ctx.self?summarize(ctx.local,r):null;
  const amount=report?.total===s.total?valueNote(report,t):null;
  let format='portrait',title=titles.find(x=>!x.optional)?.id??'',compare=!!compared,showValue=false;
  const shapes=div(panel,'tools shapes');
  const draw=()=>{
    const chosen=titles.find(x=>x.id===title);
    data.verdict=chosen&&{label:words.verdict,name:chosen.name,line:chosen.line,seal:chosen.id==='overthinker'?undefined:words.seal};
    data.compare=compare?compared:undefined;
    data.note=showValue?amount:undefined;
    drawCard(card,data,{format,language,words});
    for(const b of shapes.children)b.setAttribute('aria-pressed',String(b.value===format));
  };
  for(const [id,name] of [['portrait',t('Portrait 3:4','竖图 3:4')],['square',t('Square 1:1','方图 1:1')],['wide',t('Wide 16:9','横图 16:9')]])
    btn(shapes,name,()=>{format=id;draw();}).value=id;
  if(titles.length||compared||amount){
    const lines=div(panel,'tools shapes');
    if(titles.length)select(lines,[...titles.map(x=>[x.id,x.name]),['',t('No title','不要称号')]],title,id=>{title=id;draw();}).setAttribute('aria-label',t('Title','称号'));
    if(compared){
      const toggle=btn(lines,t('Ahead of half','超过一半'),()=>{compare=!compare;toggle.setAttribute('aria-pressed',String(compare));draw();});
      toggle.setAttribute('aria-pressed','true');toggle.title=compared;
    }
    if(amount){
      const toggle=btn(lines,t('API equivalent','API 等价金额'),()=>{
        showValue=!showValue;
        toggle.setAttribute('aria-pressed',String(showValue));
        draw();
      });
      toggle.setAttribute('aria-pressed','false');
      toggle.title=t('All tokens priced in USD. Fee and multiplier stay private.', '全部 Token 均已按美元估价。卡片不含月费和倍数。');
    }
    if(titles.length)el(lines,'small',t('Winter 2026 set · 24 titles','2026 冬季版 · 共 24 种称号'));
  }
  draw();
  pictureActions(panel,card,()=>'AI-Usage-League-'+r.key.replace('..','_')+'-'+format+'.png',ctx,t);
  el(panel,'small',ctx.self?t('Made on this device. It shows only what you see here: no account, no device, no prompts.','在本机生成。卡片只包含你在这里看到的内容，不含账号、设备和对话。')
    :t('Made on this device from a public profile.','在本机根据公开资料生成。'));
}
// Save is always there. Copy and share appear where the browser or the app has them.
function pictureActions(panel,canvas,name,ctx,t){
  const row=div(panel,'tools shapes'),status=el(panel,'small','');
  status.setAttribute('role','status');
  const say=text=>{status.textContent=written(text);};
  const attempt=async(work,done)=>{
    try{say(await work()===false?'':done);}
    catch{say(t('That did not work here. Save the PNG instead.','这里无法完成，请改用保存 PNG。'));}
  };
  if(canCopy(ctx.local.pictures))btn(row,t('Copy image','复制图片'),()=>attempt(()=>copyPicture(canvas),t('Copied. Paste it into your post.','已复制，粘贴到要发布的地方即可。')),'primary');
  if(canShare(ctx.local.pictures))btn(row,t('Share…','分享…'),()=>attempt(()=>sharePicture(canvas,name()),''));
  btn(row,t('Save PNG','保存 PNG'),()=>savePicture(canvas,name()),canCopy(ctx.local.pictures)?undefined:'primary');
}

export function periodPulse(input,r){
  const start=Date.parse(r.start),span=(Date.parse(r.end)-start)/unit+1;
  if(r.id==='all'||span<1||span>366)return null;
  const previous=countRows(input,{start:day(start-span*unit),end:day(start-unit)});
  if(!previous.total)return null;
  const current=countRows(input,r);
  return {span,previous,current,delta:(current.total/previous.total-1)*100};
}
function pulse(host,input,r,t){
  const result=periodPulse(input,r);
  if(!result)return;
  const {span,previous,current,delta}=result;
  const area=div(host,'pulse');
  const info=div(area);
  el(info,'small',span===1?t('Recorded · previous day','已记录 · 前一天'):t('Recorded · previous ','已记录 · 前 ')+span+t(' days',' 天'));
  el(info,'b',short(previous.total)+'   '+(delta>0?'+':'')+delta.toFixed(1)+'%');
  el(info,'small',t('Days with data ','有记录天数 ')+previous.days.length+' → '+current.days.length);
  // One day against one day is two numbers, which the line above gives.
  if(span===1)return;
  const plot=el(area,'canvas');plot.width=360;plot.height=88;
  const ctx=plot.getContext('2d'),palette=themePalette();
  const peak=Math.max(...[...previous.days,...current.days].map(x=>x[1]));
  for(const [i,stats] of [previous,current].entries()){
    const origin=Date.parse(r.start)-(1-i)*span*unit;
    ctx.strokeStyle=i?palette.pulseCurrent:palette.pulsePrevious;ctx.fillStyle=ctx.strokeStyle;
    ctx.lineWidth=3;ctx.lineJoin='round';ctx.beginPath();
    let last=-2;
    for(const [date,value] of stats.days){
      const n=(Date.parse(date)-origin)/unit,x=span===1?180:6+n*348/(span-1),y=82-75*value/peak;
      if(n===last+1)ctx.lineTo(x,y);else ctx.moveTo(x,y);
      ctx.fillRect(x-2,y-2,4,4);last=n;
    }
    ctx.stroke();
  }
  plot.title=t('Mint: selected · gray: preceding equal span. Gaps have no records.','薄荷色为本期，灰色为上个等长周期。空缺处无记录。');
}
function inspectUsage(title,rows,t,readCatalog){
  const box=modal(title);
  const stats=countRows({rows},{start:'',end:'9999'});
  statsLine(box,[[t('Tokens','Tokens'),short(stats.total)],[t('Active days','活跃天数'),stats.days.length],
    [t('Peak day','单日峰值'),short(achievements(stats).peak)]]);
  if(readCatalog&&title!=='other'){
    const info=div(box,'block catalog-preview');
    const head=div(info,'line');
    el(head,'h3',t('Model details','模型明细'));
    let key;
    btn(head,t('Model catalog','模型库'),()=>openCatalog(readCatalog,t,key));
    withCatalog(info,readCatalog,t,(slot,db)=>{
      key=modelRates(slot,db,title,t);
    });
  }
  const focus=div(box,'block dayFocus');
  const inspect=d=>dayDetails(focus,{rows},d,t);
  inspect(stats.days.at(-1)[0]);
  trend(box,rows,t,inspect);
}
function identity(input,s,r,t,ctx){
  const h=by('hero');h.className='identity';
  const {peak,best}=achievements(s);
  const line=div(h,'line'),who=div(line,'who');
  const art=div(who,'crest');
  if(ctx.photo){
    ctx.photo(art);
  }else if(!ctx.self && ctx.autoAvatar){
    ctx.autoAvatar(art);
  }else{
    const tierIdx=s.total?tiers.indexOf(tierOf(s.total)):0;
    art.append(medalIcon('tier_'+(tierIdx+1),!!s.total,180));
  }
  const title=div(who);
  el(title,'h2',input.name||ctx.name||t('My usage','我的用量'));
  const b=ctx.local.boards?.find(x=>x.period===r.key);
  const size=b?.scores.length;
  const rank=ctx.self&&size&&s.total?1+b.scores.filter(x=>x>s.total).length:(ctx.place??input.lifetimeRank);
  const sub=div(title,'who-sub');
  if(!ctx.self&&ctx.name)el(sub,'small',ctx.name);
  if(rank){
    const chip=el(sub,'span',undefined,'rankchip');
    chip.title=stamp(b?.fetched);
    el(chip,'span',ctx.self?t('Trial','试排'):(r.id==='all'||!ctx.place?t('All-time rank','历史总榜'):'Tokscale'));
    el(chip,'b','#'+rank+(ctx.self?' / '+(size+1):''));
  }
  if(ctx.self){
    const tierNames=cardWords(t).tiers;
    el(sub,'small',(s.total?formatTierLabel(tierNames[tiers.indexOf(tierOf(s.total))],s.total):'—')+(hasCloud(input,r)?' · '+t('Synced usage','同步用量')+t(' · includes cache',' · 含缓存'):t(' · Local only · includes cache',' · 仅本机 · 含缓存')));
  }else{
    if(input.joined)el(sub,'small',t('Joined ','加入 ')+stamp(input.joined).slice(0,7));
    if(input.updated)el(sub,'small',t('Updated ','更新 ')+stamp(input.updated));
  }
  pulse(line,input,r,t);
  const headerActions=div(line,'tools');
  if(ctx.preview){
    const status=el(headerActions,'small',input.previewSaved
      ?t('Saved totals · Updating…','上次统计 · 正在更新…')
      :t('Reading selected local logs…','正在读取所选的本机日志…'),'read-progress');
    status.setAttribute('role','status');
  }else if((ctx.self||ctx.compare)&&s.total&&s.days.length)btn(headerActions,t('Share card','分享卡'),()=>shareCard(s,r,ctx,t)).id='share-card';
  if(ctx.compare)btn(headerActions,ctx.comparing?t('Back to usage','返回用量'):t('Compare with me','与我对比'),ctx.compare,'primary');
  else if(ctx.self){
    const track=div(line,'milestone');
    const tierNames=cardWords(t).tiers;
    const tierIdx=s.total?tiers.indexOf(tierOf(s.total)):-1;
    const nextTier=tiers[tierIdx+1];
    if(nextTier){
      const nextName=tierNames[tierIdx+1];
      const pct=Math.floor((s.total/nextTier.from)*1000)/10;
      el(track,'strong',nextName.toUpperCase()+'   '+pct+'%');
      const meter=el(track,'meter');meter.max=nextTier.from;meter.value=Math.min(s.total,nextTier.from);
      el(track,'small',t('Remaining ','还差 ')+num(nextTier.from-s.total));
    }else{
      el(track,'strong',formatTierLabel(tierNames[tiers.length-1],s.total)+' · '+t('Unlocked','已解锁'));
      const meter=el(track,'meter');meter.max=1;meter.value=1;
      el(track,'small',t('1T tokens','累计 1 万亿'));
    }
  }
  const mix=breakdown(input.mix??input.rows,r,s.total);
  const daily=input.mix?.filter(x=>x.date>=r.start&&x.date<=r.end)??[];
  const periodCost=daily.length&&daily.every(x=>Number.isFinite(x.cost))?daily.reduce((sum,x)=>sum+x.cost,0):null;
  const isAllTimePublic=!ctx.self&&r.id==='all'&&input.stats&&Number.isFinite(input.stats.totalTokens);
  const heroTokens=isAllTimePublic?input.stats.totalTokens:s.total;
  const heroCost=isAllTimePublic&&Number.isFinite(input.stats.totalCost)?input.stats.totalCost:periodCost;
  const heroDays=isAllTimePublic&&Number.isFinite(input.stats.activeDays)?input.stats.activeDays:s.days.length;
  const items=!ctx.self&&!ctx.member
    ?[
      [isAllTimePublic?t('All-time tokens','历史总 Token'):t('Tokens','Token 总量'),heroTokens?short(heroTokens):'—',heroTokens?num(heroTokens):''],
      [isAllTimePublic?t('All-time cost','历史总费用'):t('Est. cost','估算费用'),heroCost!=null?money(heroCost):'—'],
      [isAllTimePublic?t('Active days (1y)','近一年活跃天数'):t('Active days','活跃天数'),heroDays?num(heroDays):'—'],
      [input.submissions!=null?t('All submissions','历史提交次数'):t('Best streak','最长连续天数'),input.submissions!=null?num(input.submissions):(best||'—')],
    ]
    :[
      [t('Tokens','Token 总量'),s.total?short(s.total):'—',s.total?num(s.total):''],
      [t('Active days','活跃天数'),s.days.length||'—'],
      [t('Best streak','最长连续天数'),best||'—'],
      [t('Peak day','单日峰值'),peak?short(peak):'—'],
      [t('Cache read','缓存读取'),mix?rate(mix.parts[2],s.total):'—'],
    ];
  statsLine(h,items);h.querySelector('.metric b').title=num(heroTokens||0);
  const meta=div(h,'line meta');
  el(meta,'small',ctx.note);
  if(daily.length&&daily.every(x=>Number.isFinite(x.messages))){
    const messages=daily.reduce((sum,x)=>sum+x.messages,0);
    el(meta,'small',num(messages)+messageWord(messages,t));
  }
  if(ctx.self&&b)el(meta,'small',t('Snapshot ','试排快照 ')+stamp(b.fetched));
}
function mixPanel(p,rows,r,s,t,statsFallback=null){
  let mix=breakdown(rows,r,s.total);
  let totalForMix=s.total;
  if(!mix&&statsFallback&&r.id==='all'&&[statsFallback.inputTokens,statsFallback.outputTokens,statsFallback.cacheReadTokens,statsFallback.cacheWriteTokens].every(Number.isFinite)){
    const reason=Number.isFinite(statsFallback.reasoningTokens)?statsFallback.reasoningTokens:0;
    const parts=[statsFallback.inputTokens,statsFallback.outputTokens,statsFallback.cacheReadTokens,statsFallback.cacheWriteTokens,reason];
    totalForMix=parts.reduce((a,b)=>a+b,0);
    if(totalForMix>0)mix={parts,complete:true,known:Number.isFinite(statsFallback.reasoningTokens)};
  }
  const box=div(p,'block mixbox');
  el(box,'h3',t('Token mix','Token 构成'));
  el(box,'small',t('Distribution across input, output, cache, and reasoning tokens.','输入、输出、缓存与推理 Token 分布。'));
  if(!mix){el(box,'p',t('No reconciled breakdown for this period.','本期缺少能与总量核对的完整分类。'));return;}
  const band=div(box,'band'),labels=t(['Input','Output','Cache read','Cache write','Reasoning'],['输入','输出','缓存读取','缓存写入','推理']);
  const grid=div(box,'mix-grid'),mixColors=themePalette().mix;
  mix.parts.forEach((v,i)=>{
    const segment=el(band,'span');segment.style.flexGrow=Math.max(v,0);segment.style.background=mixColors[i];
    const cell=div(grid,'mix-cell');
    const head=div(cell,'mix-cell-head');
    const dot=el(head,'i');dot.style.background=mixColors[i];
    el(head,'span',labels[i]);
    el(cell,'b',i===4&&!mix.known?'—':short(v)).title=num(v);
    el(cell,'small',i===4&&!mix.known?'—':rate(v,totalForMix));
  });
  if(!mix.complete)el(box,'small',t('Reasoning is separated only where reported. Other output can include reasoning.','仅拆出明确披露的推理量，其他输出可能含推理。'));
}
// Orthographic projection of a week-by-week field of square prisms.
// Hit testing uses the same projected faces, in reverse paint order.
function terrain(viewport,grid,hover,items,t,open){
  const scene=div(viewport,'scene'),canvas=el(scene,'canvas');
  canvas.tabIndex=0;
  const tools=div(scene,'line');
  el(tools,'small',t('Drag to orbit · Select a column for details','拖动旋转 · 点击柱体查看用量'));
  btn(tools,t('Reset view','复位'),()=>{yaw=initial;pitch=.62;paint();});
  canvas.setAttribute('aria-label',t('Daily tokens in 3D. Arrows to select, Enter for details.','三维每日用量，方向键选择日期，回车查看。'));
  const c=canvas.getContext('2d'),active=items.filter(v=>v.n);
  let yaw=-.52,pitch=.62,pick=active.at(-1),faces=[],drag;
  const weeks=items.at(-1).x+1;
  const initial=weeks<7?-1.18:-.4;yaw=initial;
  function paint(){
    if(scene.hidden||!canvas.clientWidth)return;
    const w=canvas.clientWidth,h=canvas.clientHeight,palette=themePalette();
    canvas.width=w*2;canvas.height=h*2;c.scale(2,2);
    const ca=Math.cos(yaw),sa=Math.sin(yaw),cb=Math.cos(pitch),sb=Math.sin(pitch);
    const height=Math.max(2,Math.min(weeks*.68,7));
    const scale=Math.min((w-18)/(weeks*Math.abs(ca)+7*Math.abs(sa)),(h-18)/((weeks*Math.abs(sa)+7*Math.abs(ca))*sb+height*cb));
    function project(x,z,y){
      const u=x-weeks/2,v=z-3.5,d=u*sa+v*ca;
      return [w/2+scale*(u*ca-v*sa),h/2+scale*(d*sb-(y-height*.5)*cb),d];
    }
    faces=[];
    const order=[...items].sort((a,b)=>(a.x-b.x)*sa+(a.z-b.z)*ca);
    for(const obj of order){
      const {x,z,f,n}=obj;
      const corners=[[.07,.07],[.93,.07],[.93,.93],[.07,.93]];
      const plane=y=>corners.map(([dx,dz])=>project(x+dx,z+dz,y));
      const top=plane(n ? .08+f*(height-.08) : 0),base=plane(0);
      const hue=palette.terrainLight
        ?({blue:218,iris:262,ice:196,jade:170}[grid.dataset.palette]??218)-f*(grid.dataset.palette==='blue'?42:16)
        :({blue:220,iris:264,ice:222,jade:178}[grid.dataset.palette]??220)-f*35;
      function face(points,l){
        const path=new Path2D();
        for(const [u,v] of points)path.lineTo(u,v);
        path.closePath();
        c.fillStyle=n?'hsl('+hue+' '+palette.terrainSat+'% '+l+'%)':palette.terrainEmpty;c.fill(path);
        if(!n&&palette.terrainEmptyStroke){c.lineWidth=.6;c.strokeStyle=palette.terrainEmptyStroke;c.stroke(path);}
        if(obj===pick){c.lineWidth=1.5;c.strokeStyle=palette.terrainPick;c.stroke(path);}
        faces.push({path,obj});
      }
      if(n)for(const i of [ca>0?2:0,sa>0?1:3]){
        const j=(i+1)%4;
        const sideL=palette.terrainLight?(i%2?44:52)-12*f:(i%2?23:34)+19*f;
        face([base[i],base[j],top[j],top[i]],sideL);
      }
      face(top,palette.terrainLight?64-18*f:54+26*f);
    }
  }
  const inspect=obj=>{
    if(!obj?.n||pick===obj)return;
    pick=obj;hover.textContent=written(obj.d+' · '+num(obj.n));paint();
  };
  function hit(e){
    for(let i=faces.length-1;i>=0;i--){
      const {path,obj}=faces[i];
      if(c.isPointInPath(path,e.offsetX*2,e.offsetY*2))return obj;
    }
  }
  canvas.onpointerdown=e=>{drag={x:e.clientX,y:e.clientY,a:yaw,b:pitch};canvas.setPointerCapture(e.pointerId);};
  canvas.onpointermove=e=>{
    if(!drag){inspect(hit(e));return;}
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(Math.abs(dx)+Math.abs(dy)<4)return;
    drag.moved=true;yaw=drag.a+dx*.012;pitch=Math.min(1.42,Math.max(.16,drag.b+dy*.008));paint();
  };
  canvas.onpointerup=e=>{
    const obj=hit(e);
    if(drag&&!drag.moved&&obj?.n){inspect(obj);open(obj.d);}
    drag=null;
  };
  canvas.onpointercancel=()=>{drag=null;};
  canvas.onkeydown=e=>{
    const i=active.indexOf(pick);
    if(e.key==='Enter'&&pick)open(pick.d);
    if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();inspect(active[i+(e.key==='ArrowLeft'?-1:1)]);}
  };
  scene.hidden=true;
  new ResizeObserver(paint).observe(canvas);
  return on=>{scene.hidden=!on;grid.hidden=on;paint();};
}

function calendar(root,days,t,open,r){
  const box=div(root,'block contribution'),line=div(box,'line');
  const map=new Map(days),peak=Math.max(...map.values());
  const last=Date.parse(r.end),first=Math.max(Date.parse(r.id==='all'?days[0][0]:r.start),last-365*unit);
  const firstDay=day(first),lastDay=day(last);
  const shownActive=days.filter(([d,n])=>n>0&&d>=firstDay&&d<=lastDay).length;
  const titleWrap=div(line);
  el(titleWrap,'h3',t('Contributions','活跃日历'));
  el(titleWrap,'small',shownActive+(single(shownActive)?t(' active day · ',' 天活跃 · '):t(' active days · ',' 天活跃 · '))+firstDay+' — '+lastDay);
  const controls=div(line,'tools'),hover=el(controls,'small');
  const viewport=div(box,'calScroll'),grid=div(viewport,'calendar');
  grid.dataset.palette='blue';
  const compact=last-first<31*unit;
  if(compact)grid.classList.add('compact');
  const pad=compact?0:(new Date(first).getUTCDay()+6)%7;
  const colOffset=compact?0:1;

  if(!compact){
    grid.classList.add('yearmap');
    const weekdays=t(['Mon','Wed','Fri'],['周一','周三','周五']);
    [0,2,4].forEach((rowIdx,i)=>{
      const tag=el(grid,'small',weekdays[i],'day-tag');
      tag.style.gridArea=(2+rowIdx)+' / 1';
    });
  }
  let selected;
  const buttons=[],items=[];
  for(let ms=first;ms<=last;ms+=unit){
    const d=day(ms),n=map.get(d);
    const b=btn(grid,compact?d.slice(-2):'',()=>{selected?.setAttribute('aria-pressed','false');selected=b;b.setAttribute('aria-pressed','true');open(d);},'cell');
    if(!compact&&(d.endsWith('-01')||ms===first)){
      const col=Math.floor(((ms-first)/unit+pad)/7);
      if(ms===first||col>=3){
        const tag=el(grid,'small',d.slice(5,7),'monthTag');
        tag.style.gridArea='1 / '+(col+1+colOffset);
      }
    }
    b.disabled=!n;
    const f=n?Math.sqrt(n/peak):0;
    b.dataset.level=Math.ceil(5*f);
    if(!compact){
      const index=(ms-first)/unit+pad;
      b.style.gridArea=(2+index%7)+' / '+(1+colOffset+Math.floor(index/7));
    }
    const slot=Math.round((ms-first)/unit)+(new Date(first).getUTCDay()+6)%7;
    items.push({d,n,f,x:Math.floor(slot/7),z:slot%7});
    b.title=d+' · '+(n?num(n):t('No record','无记录'));
    b.setAttribute('aria-label',b.title);
    b.onfocus=b.onpointerenter=()=>hover.textContent=written(b.title);
    if(n){const i=buttons.length;buttons.push(b);b.onkeydown=e=>{
      const step={ArrowLeft:-1,ArrowRight:1,ArrowUp:-1,ArrowDown:1,Home:-i,End:buttons.length-1-i}[e.key];
      if(step!=null){e.preventDefault();buttons[i+step]?.focus();}
    };}
  }
  selected=buttons.at(-1);selected?.setAttribute('aria-pressed','true');
  hover.textContent=written(selected?.title??'');
  const display=terrain(viewport,grid,hover,items,t,open);
  for(const mode of ['2D','3D']){
    const button=btn(controls,mode,()=>{
      viewport.classList.toggle('depth',mode==='3D');display(mode==='3D');
      for(const b of controls.querySelectorAll('button'))b.setAttribute('aria-pressed',b===button);
    });button.setAttribute('aria-pressed',mode==='2D');
  }
  let legend;
  select(controls,[['blue',t('Blue','深蓝')],['iris',t('Iris','鸢尾')],['ice',t('Ice','冰蓝')],['jade',t('Jade','翡翠')]],'blue',v=>{grid.dataset.palette=v;if(legend)legend.dataset.palette=v;display(grid.hidden);}).setAttribute('aria-label',t('Color','配色'));
  const foot=div(box,'line');
  el(foot,'small',t('Select a day for details','点日期查看明细'));
  legend=div(foot,'cal-legend');
  legend.dataset.palette='blue';
  el(legend,'span',t('Low','低'));
  for(let lv=0;lv<=5;lv++){
    const swatch=el(legend,'span',undefined,'cell');
    swatch.dataset.level=String(lv);
  }
  el(legend,'span',t('High','高'));
  viewport.scrollLeft=viewport.scrollWidth;
}
function modelPanel(root,rows,t,group='model',initialLimit=10,readCatalog){
  const panel=div(root,'block'),head=div(panel,'line');
  el(head,'h3',group==='model'?t('Model usage','模型用量'):t('Tools','工具用量'));
  if(readCatalog)btn(head,t('Model catalog','模型库'),()=>openCatalog(readCatalog,t));
  const cost=rows.length&&rows.every(x=>Number.isFinite(x.cost));
  const body=div(panel,'ranking');
  let limit=initialLimit;
  function draw(metric){
    body.replaceChildren();
    const values=new Map();
    for(const x of rows){
      const name=x[group],a=values.get(name)??{total:0,cost:0};
      a.total+=x.total;a.cost+=x.cost??0;values.set(name,a);
    }
    const sum=rows.reduce((s,x)=>s+x[metric],0);
    const list=[...values].sort((a,b)=>b[1][metric]-a[1][metric]);
    const top=div(body,'modelRow');
    for(const v of [t('Name','名称'),t('Tokens','Tokens'),...(cost?[t('Cost','成本')]:[]),t('Share','占比')])el(top,'small',v);
    for(const [k,a] of list.slice(0,limit)){
      const row=div(body,'modelRow');
      const name=group==='source'?sourceName(k):k;
      btn(row,name+'  ›',()=>inspectUsage(name,rows.filter(x=>x[group]===k),t,readCatalog),'person');
      el(row,'span',short(a.total)).title=num(a.total);
      if(cost)el(row,'span',money(a.cost));
      el(row,'small',rate(a[metric],sum));
      const line=el(row,'meter');line.max=sum||1;line.value=a[metric];
    }
    if(limit<list.length){
      btn(body,t('Show more','查看更多')+' ('+list.length+')',()=>{limit+=40;draw(metric);});
    }
  }
  if(cost)select(head,[['total',t('Tokens','Tokens')],['cost',t('Cost','成本')]],'total',draw).setAttribute('aria-label',t('Measure','度量'));
  draw('total');
}
// The rows of one tool on one day, a line per model and device. A row is one
// session, so forty sessions on a model would be forty lines that read alike.
export function modelLines(items){
  const lines=new Map();
  for(const x of items){
    const id=x.model+'\n'+(x.device??'');
    const line=lines.get(id)??{model:x.model,device:x.device,rows:[],total:0};
    line.rows.push(x);line.total+=x.total;
    lines.set(id,line);
  }
  return [...lines.values()].sort((a,b)=>b.total-a.total);
}
function dayDetails(box,input,d,t,readCatalog){
  box.replaceChildren();
  const r={start:d,end:d},s=countRows(input,r),rows=input.rows.filter(x=>x.date===d);
  const head=div(box,'line');
  const headLeft=div(head);
  el(headLeft,'h3',t('Day Breakdown','单日明细'));
  el(headLeft,'small',d);
  const daily=input.mix?.find(x=>x.date===d);
  const messages=daily?.messages??(rows.length&&rows.every(x=>Number.isFinite(x.messages))?rows.reduce((a,x)=>a+x.messages,0):null);
  const kpis=div(box,'day-kpi-row');
  const k1=div(kpis,'day-kpi');el(k1,'small',t('Total tokens','Token 总量'));el(k1,'b',short(s.total)).title=num(s.total);
  const k2=div(kpis,'day-kpi');el(k2,'small',t('Cost','成本'));el(k2,'b',Number.isFinite(daily?.cost)?money(daily.cost):'—');
  const k3=div(kpis,'day-kpi');el(k3,'small',t('Messages','消息数'));el(k3,'b',Number.isFinite(messages)?num(messages):'—');
  const dayMix=breakdown(input.mix??rows,r,s.total);
  if(dayMix){
    el(box,'small',t('Token categories','Token 分类'));
    const cats=div(box,'day-cats');
    const labels=t(['Input','Output','Cache read','Cache write','Reasoning'],['输入','输出','缓存读取','缓存写入','推理']);
    dayMix.parts.forEach((v,i)=>{
      const c=div(cats);el(c,'small',labels[i]);
      el(c,'b',i===4&&!dayMix.known?'—':short(v)).title=num(v);
    });
  }
  if(!rows.length)return;
  el(box,'small',t('Tools and models','工具与模型'));
  const byClient=new Map();
  for(const x of rows){
    const list=byClient.get(x.source)??[];
    list.push(x);
    byClient.set(x.source,list);
  }
  const clientGroups=[...byClient.entries()].map(([source,items])=>{
    const total=items.reduce((sum,x)=>sum+x.total,0);
    const hasCost=items.every(x=>Number.isFinite(x.cost));
    const cost=hasCost?items.reduce((sum,x)=>sum+x.cost,0):null;
    return {source,items,total,cost};
  }).sort((a,b)=>b.total-a.total);
  const listWrap=div(box,'client-list');
  const shortLabels=t(['In','Out','Read','Write','Think'],['输入','输出','读取','写入','推理']);
  for(const group of clientGroups){
    const card=div(listWrap,'client-card');
    const cHead=div(card,'client-head'),cLeft=div(cHead,'client-head-left');
    const dot=el(cLeft,'span',undefined,'client-dot');dot.style.background=clientColor(group.source);
    el(cLeft,'b',sourceName(group.source));
    el(cHead,'small',short(group.total)+(group.cost!=null?' · '+money(group.cost):''));
    for(const x of modelLines(group.items)){
      const sum=key=>x.rows.every(y=>Number.isFinite(y[key]))?x.rows.reduce((a,y)=>a+y[key],0):null;
      const cost=sum('cost'),messages=sum('messages');
      const mRow=div(card,'client-model');
      const top=div(mRow,'client-model-top');
      if(readCatalog&&x.model&&x.model!=='other')btn(top,x.model+'  ›',()=>openCatalog(readCatalog,t,x.model),'person');
      else el(top,'span',x.model);
      el(top,'strong',cost!=null?money(cost):short(x.total)).title=num(x.total);
      const parts=[short(x.total)+t(' tokens',' tokens')];
      const m=breakdown(x.rows,r,x.total);
      if(m)parts.push(...shortLabels.map((lbl,i)=>(i===4&&!m.known)?'':(m.parts[i]>0?lbl+' '+short(m.parts[i]):'')).filter(Boolean));
      if(messages>0)parts.push(num(messages)+messageWord(messages,t));
      if(x.rows.length>1)parts.push(x.rows.length+' '+t('sessions','个会话'));
      if(x.device)parts.push(deviceLabel(x.device,t));
      el(mRow,'small',parts.join(' · '));
    }
  }
}
function usageDetailsCard(side,input,rows,s,r,t,readCatalog){
  const box=div(side,'block insight');
  const head=div(box,'line');
  el(head,'h3',t('Usage details','用量洞察'));
  const hasModelCost=rows.length&&rows.every(x=>Number.isFinite(x.cost));
  const hasUsageCost=input.modelUsage?.length&&input.modelUsage.every(x=>Number.isFinite(x.cost));
  let rankBy=(hasModelCost||hasUsageCost)?'cost':'tokens';
  const toggleWrap=div(head,'tools');
  const content=div(box,'stack');
  function drawDetails(){
    content.replaceChildren();
    let favName=s.models[0]?.name??'—',favSub='';
    if(r.id==='all'&&input.modelUsage?.length){
      const sorted=[...input.modelUsage].sort((a,b)=>rankBy==='cost'?(b.cost??0)-(a.cost??0):b.tokens-a.tokens);
      const top=sorted[0];
      if(top){
        favName=top.model;
        const pct=Number.isFinite(top.percentage)?top.percentage.toFixed(1)+'%':rate(top.tokens,s.total);
        favSub=(rankBy==='cost'&&Number.isFinite(top.cost)?money(top.cost):short(top.tokens))+' · '+pct;
      }
    }else if(rows.length){
      const map=new Map();
      for(const x of rows){
        const cur=map.get(x.model)??{tokens:0,cost:0};
        cur.tokens+=x.total;cur.cost+=x.cost??0;map.set(x.model,cur);
      }
      const sum=rows.reduce((acc,x)=>acc+(rankBy==='cost'?(x.cost??0):x.total),0);
      const top=[...map.entries()].sort((a,b)=>b[1][rankBy]-a[1][rankBy])[0];
      if(top){
        favName=top[0];
        favSub=(rankBy==='cost'?money(top[1].cost):short(top[1].tokens))+' · '+rate(top[1][rankBy],sum);
      }
    }
    const kpis=div(content,'detail-kpis');
    const f1=div(kpis);
    el(f1,'small',t('Favorite model','常用模型'));
    if(readCatalog&&favName&&favName!=='—'&&favName!=='other')btn(f1,favName,()=>openCatalog(readCatalog,t,favName),'person');
    else el(f1,'b',favName);
    if(favSub)el(f1,'small',favSub);
    const f2=div(kpis);
    el(f2,'small',input.sessions!=null?t('Sessions · all','会话 · 历史'):t('Tools','工具'));
    el(f2,'b',input.sessions!=null?num(input.sessions):String(s.agents.length));
    const f3=div(kpis);
    el(f3,'small',t('Models','模型'));
    el(f3,'b',String(r.id==='all'&&input.modelsList?.length?input.modelsList.length:s.models.length));
    // A public profile names the tools of its latest submission; a period has its own.
    const latest=r.id==='all'&&input.clients?.length;
    const toolList=latest?input.clients:s.agents.map(a=>a.name);
    if(toolList.length){
      const pg=div(content,'chip-group');
      el(pg,'small',latest?t('Tools (latest)','使用工具'):t('Tools','使用工具'));
      const chips=div(pg,'chips');
      for(const name of toolList)el(chips,'span',sourceName(name),'chip');
    }
    if(input.mcpServers?.length){
      const mg=div(content,'chip-group');
      el(mg,'small',t('MCP servers (latest)','MCP 服务'));
      const chips=div(mg,'chips');
      for(const name of input.mcpServers)el(chips,'span',name,'chip');
    }
    if(input.lifetimeRank)el(content,'small',t('Lifetime rank #','历史总榜 #')+num(input.lifetimeRank)+(input.submissions!=null?' · '+t('Lifetime submissions ','历史提交 ')+num(input.submissions):''));
  }
  if(hasModelCost||hasUsageCost){
    const sub=div(toggleWrap,'tools subtabs');
    const cBtn=btn(sub,t('Cost','成本'),()=>{rankBy='cost';cBtn.setAttribute('aria-pressed','true');tBtn.setAttribute('aria-pressed','false');drawDetails();});
    const tBtn=btn(sub,t('Tokens','Tokens'),()=>{rankBy='tokens';tBtn.setAttribute('aria-pressed','true');cBtn.setAttribute('aria-pressed','false');drawDetails();});
    cBtn.setAttribute('aria-pressed',rankBy==='cost');
    tBtn.setAttribute('aria-pressed',rankBy==='tokens');
  }
  drawDetails();
}
function devicesTable(root,deviceList,t){
  if(!deviceList?.length)return;
  const box=div(root,'block');
  const head=div(box,'line');
  el(head,'h3',t('Devices · all-time','设备 · 全部历史'));
  el(head,'small',deviceList.length+' '+(single(deviceList.length)?t('device','台设备'):t('devices','台设备')));
  const wrap=div(box,'devices-wrap');
  const tbl=el(wrap,'table',undefined,'devices-table');
  const thead=el(el(tbl,'thead'),'tr');
  for(const col of [t('Device','设备'),t('Tokens','Tokens'),t('Cost','成本'),t('Active days','活跃天数')])el(thead,'th',col).scope='col';
  const tbody=el(tbl,'tbody');
  for(const d of [...deviceList].sort((a,b)=>b.totalTokens-a.totalTokens)){
    const tr=el(tbody,'tr');
    const tdName=el(tr,'td');
    el(tdName,'b',d.customName||d.displayName||t('Unnamed device','未命名设备'));
    if(d.lastSubmittedAt)el(tdName,'small',t('Last submitted ','最近提交 ')+relativeAgo(d.lastSubmittedAt,t));
    el(tr,'td',short(d.totalTokens)).title=num(d.totalTokens);
    el(tr,'td',d.totalCost!=null?money(d.totalCost):'—');
    el(tr,'td',num(d.activeDays));
  }
}
function trend(root,rows,t,open,comparison=false){
  if(!rows.length)return;
  const box=div(root,'block trend'),head=div(box,'line');
  el(head,'h3',comparison?t('Daily comparison','每日对比'):t('Usage over time','用量趋势'));
  const tools=div(head,'tools'),legend=div(box,'tools legend');
  const canvas=el(box,'canvas',undefined,'plot');canvas.width=1600;canvas.height=320;
  canvas.tabIndex=0;canvas.setAttribute('aria-label',t('Left or right to inspect, Enter for details','左右键切换，回车查看明细'));
  const axis=div(box,'line axis'),tip=div(box,'readout');
  const uniqueDates=new Set(rows.map(x=>x.date)).size;
  let key=comparison?'source':'model',windowSize=(!comparison&&uniqueDates>90)?30:1,metric='total',filter='',reverse=false;
  if(!comparison){
    select(tools,[['model',t('By model','按模型')],['source',t('By tool','按工具')]],key,v=>{key=v;draw();}).setAttribute('aria-label',t('Group by','分组方式'));
    const providers=[...new Set(rows.map(x=>x.source))];
    select(tools,[['',t('All tools','全部工具')],...providers.map(x=>[x,sourceName(x)])],'',v=>{filter=v;draw();}).setAttribute('aria-label',t('Tool','工具'));
    if(rows.every(x=>Number.isFinite(x.cost)))select(tools,[['total',t('Tokens','Tokens')],['cost',t('Cost','成本')]],metric,v=>{metric=v;draw();}).setAttribute('aria-label',t('Measure','度量'));
  }
  select(tools,[['1',t('Daily','每日')],['7',t('7d average','7 日均值')],['30',t('30d average','30 日均值')]],String(windowSize),v=>{windowSize=Number(v);draw();}).setAttribute('aria-label',t('Averaging','平均方式'));
  const flip=btn(tools,'⇄',()=>{reverse=!reverse;flip.setAttribute('aria-pressed',reverse);draw();});
  flip.title=t('Reverse time','反转时间顺序');
  function draw(){
    const map=new Map(),totals=new Map();
    for(const x of rows){
      if(filter&&x.source!==filter)continue;
      const name=x[key],n=x[metric],bucket=map.get(x.date)??new Map();
      bucket.set(name,(bucket.get(name)??0)+n);map.set(x.date,bucket);totals.set(name,(totals.get(name)??0)+n);
    }
    const dates=[...map.keys()].sort();
    const keys=[...totals.keys()].sort((a,b)=>totals.get(b)-totals.get(a));
    const names=comparison?keys.slice(0,6):byMaker(keys.slice(0,6),totals,key),shown=names.length;
    if(keys.length>6)names.push(t('Others','其他'));
    legend.replaceChildren();axis.replaceChildren();
    const first=Date.parse(dates[0]),last=Date.parse(dates.at(-1));
    const points=[],rolling=names.map(()=>0),counts=names.map(()=>0);
    const raw=[];
    for(let ms=first;ms<=last;ms+=unit){
      const d=day(ms),m=map.get(d),values=names.map(()=>null);
      if(m)for(const [k,v] of m){
        const i=names.indexOf(k),j=i<0?6:i;values[j]=(values[j]??0)+v;
      }
      raw.push(values);
      const valuesAvg=values.map((v,i)=>{
        const prev=raw[raw.length-windowSize-1]?.[i];
        if(prev!=null){rolling[i]-=prev;counts[i]--;}
        if(v!=null){rolling[i]+=v;counts[i]++;}
        return counts[i]?rolling[i]/counts[i]:null;
      });
      points.push({d,v:valuesAvg,observed:!!m});
    }
    // Stacked means share one denominator per observed day.
    if(!comparison&&windowSize>1){
      const totals=names.map(()=>0);let n=0;
      points.forEach((p,j)=>{
        n+=Number(p.observed)-Number(points[j-windowSize]?.observed??false);
        p.v=totals.map((a,k)=>{
          totals[k]=a+(raw[j][k]??0)-(raw[j-windowSize]?.[k]??0);
          return n?totals[k]/n:null;
        });
      });
    }
    if(reverse)points.reverse();
    const peak=Math.max(1,...points.map(p=>comparison?Math.max(...p.v):p.v.reduce((s,v)=>s+v,0)));
    const c=canvas.getContext('2d'),step=1600/points.length,palette=themePalette();
    const seriesHues=comparison?palette.hues:[...seriesColors(names.slice(0,shown),key),palette.hues[6]];
    names.forEach((k,i)=>{
      const tag=div(legend,'series');el(tag,'i').style.background=seriesHues[i];
      el(tag,'span',key==='source'?sourceName(k):k);
    });
    if(keys.length>6)el(legend,'small',t('+# more','另有 # 项').replace('#',keys.length-6));
    const selected=el(axis,'small');el(axis,'small',amount(peak,metric)+' ↑');
    el(axis,'small',points.at(-1).d);
    let index=reverse?0:points.length-1;
    function inspect(i){
      index=Math.max(0,Math.min(points.length-1,i));
      const p=points[index];
      c.clearRect(0,0,1600,320);
      for(let y=20;y<=320;y+=75){c.fillStyle=palette.trendGrid;c.fillRect(0,y-1,1600,1.6);}
      const base=points.map(()=>0);
      names.forEach((_,j)=>{
        const color=seriesHues[j],height=v=>v*292/peak;
        const xs=i=>(i+.5)*step;
        if(points.length<=45&&windowSize===1){
          points.forEach(({v},i)=>{
            if(v[j]==null)return;
            const h=height(v[j]),w=Math.min(120,step*.76)/(comparison?names.length:1);
            c.fillStyle=color;c.fillRect(xs(i)+(comparison?j-names.length/2:-.5)*w,320-base[i]-h,w,h);
            if(!comparison)base[i]+=h;
          });
        }else{
          c.beginPath();
          points.forEach(({v},i)=>c.lineTo(xs(i),320-base[i]-height(v[j]??0)));
          c.strokeStyle=color;c.lineWidth=3;c.stroke();
          for(let i=points.length-1;i>=0;i--){
            c.lineTo(xs(i),320-base[i]);if(!comparison)base[i]+=height(points[i].v[j]??0);
          }
          c.globalAlpha=comparison?.12:.76;c.fillStyle=color;c.fill();c.globalAlpha=1;
        }
      });
      c.fillStyle=palette.trendCursor;c.fillRect(step*(index+.5),0,2,320);
      selected.textContent=points[0].d;
      tip.replaceChildren();el(tip,'b',p.d);
      if(!p.observed&&windowSize===1)el(tip,'small',t('No observation','无记录'));
      else names.forEach((k,j)=>{
        if(p.v[j]==null)return;
        // A swatch, as in the legend: a pale shade is hard to read as text.
        const tag=div(tip,'series');el(tag,'i').style.background=seriesHues[j];
        el(tag,'span',(key==='source'?sourceName(k):k)+' '+amount(p.v[j],metric));
      });
    }
    canvas.onpointermove=e=>inspect(Math.floor(e.offsetX/canvas.clientWidth*points.length));
    canvas.onclick=e=>{inspect(Math.floor(e.offsetX/canvas.clientWidth*points.length));if(open&&points[index].observed)open(points[index].d);};
    canvas.onkeydown=e=>{
      if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();inspect(index+(e.key==='ArrowLeft'?-1:1));}
      if(e.key==='Enter'&&open&&points[index].observed)open(points[index].d);
    };
    inspect(index);
  }
  draw();
  el(box,'small',t('Averages use observed days only. Gaps have no record.','均值仅按有记录的日期计算，缺失日期无记录。'));
}
export function snapshotRows(board){
  let place=1;
  return board.scores.map((value,i)=>{
    if(i&&board.scores[i-1]!==value)place=i+1;
    return {place,value,name:board.names[i]};
  });
}

export function pairedDays(a,b){
  const maps=[a,b].map(x=>new Map(x.days));
  const dates=[...new Set([...maps[0].keys(),...maps[1].keys()])].sort();
  return dates.map(date=>({date,values:maps.map(m=>m.get(date))}));
}

function duelPoster(pair,days,r,ctx,t){
  const panel=modal(t('Challenge · local preview','双人挑战 · 本地预览'));
  const image=el(panel,'canvas');image.width=1200;image.height=1500;
  const c=image.getContext('2d'),white='#f2f5ff',grey='#9baac3',colors=['#b2a4ff','#62e3d0'];
  const text=(s,x,y,size,color=white,weight=500,max=1030,align='left')=>{
    c.font=weight+' '+size+'px system-ui';c.fillStyle=color;c.textAlign=align;writeOn(c,s,x,y,max);
  };
  function stroke(x,y,u,v,color='#ffffff27'){
    c.strokeStyle=color;c.lineWidth=1.5;c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.stroke();
  }
  const bg=c.createLinearGradient(0,0,1150,1500);
  ['#17172e','#090b14','#0a171d'].forEach((s,i)=>bg.addColorStop(i/2,s));
  c.fillStyle=bg;c.fillRect(0,0,1200,1500);
  text('✳   BURNBOARD',76,96,31,white,650);
  text('HEAD   /   HEAD',1124,96,24,grey,500,420,'right');
  stroke(76,134,1124,134);
  const start=r.id==='all'?days[0].date:r.start;
  text(start+'   —   '+r.end+'   UTC',600,207,25,grey,500,900,'center');
  c.save();c.translate(600,504);
  for(let i=0;i<96;i++){
    const a=i*Math.PI/48,radius=i%8?238:250;
    stroke(230*Math.cos(a),230*Math.sin(a),radius*Math.cos(a),radius*Math.sin(a),i%8?'#ffffff33':'#ffffff88');
  }
  // Two interlocked torus knots, lit by depth, with alternating front arcs.
  const paths=[];
  for(let j=0;j<2;j++){
    const sign=j?1:-1;
    for(let k=0;k<54;k++){
      const a=k*Math.PI/27;
      const point=u=>{
        const v=a+3*u,rad=153+58*Math.cos(v);
        const x=rad*Math.cos(2*u),y=rad*Math.sin(2*u),z=76*Math.sin(v);
        return [sign*(157+x*.98+y*.24),y*.88-x*.32+z*.45,z*.9-y*.35];
      };
      let prev=point(0);
      for(let i=1;i<=260;i++){
        const next=point(i*Math.PI/130);
        paths.push([prev,next,j]);prev=next;
      }
    }
  }
  paths.sort((a,b)=>a[0][2]-b[0][2]);
  c.lineCap='round';
  for(const [[x,y,z],[u,v],j] of paths){
    const f=(z+150)/300;
    c.lineWidth=.85+f*1.1;c.strokeStyle='hsla('+(j?183-20*f:264-28*f)+',85%,'+(22+66*f)+'%,'+(.35+f*.6)+')';
    c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.stroke();
  }
  c.restore();
  const peaks=pair.map(x=>achievements(x).peak);
  const names=[t('ME','我'),ctx.name];
  for(const side of [-1,1]){
    const x=600+side*424;
    stroke(x,504,x+side*100,504,'#ffffff46');
    stroke(x+side*86,490,x+side*86,518,'#ffffff88');
    for(let i=0;i<3;i++){
      c.beginPath();c.arc(x+side*34,504,2+6*i,0,Math.PI*2);c.strokeStyle=colors[side>0?1:0]+'66';c.stroke();
    }
  }
  pair.forEach((s,i)=>{
    const x=i?1124:76,align=i?'right':'left';
    text(names[i],x,826,36,colors[i],600,475,align);
    text(short(s.total),x,936,96,white,610,502,align);
    text(s.days.length+(single(s.days.length)?t(' active day   /   peak ',' 天活跃   /   峰值 '):t(' active days   /   peak ',' 天活跃   /   峰值 '))+short(peaks[i]),x,995,27,grey,500,490,align);
  });
  text('VS',600,917,26,grey,600,78,'center');
  for(let i=0;i<=3;i++)stroke(76,1064+i*55,1124,1064+i*55);
  const first=Date.parse(days[0].date),span=Date.parse(days.at(-1).date)-first;
  pair.forEach((s,i)=>{
    let prev;
    for(const [date,n] of s.days){
      const ms=Date.parse(date),x=span?76+1048*(ms-first)/span:600,y=1229-165*n/peaks[i];
      c.strokeStyle=c.fillStyle=colors[i];c.lineWidth=4;
      if(prev&&ms-prev.ms===unit){c.beginPath();c.moveTo(prev.x,prev.y);c.lineTo(x,y);c.stroke();}
      c.beginPath();c.arc(x,y,days.length>70?1.8:4,0,2*Math.PI);c.fill();prev={ms,x,y};
    }
  });
  text(t('Daily tokens  /  relative to each peak','每日 Token  /  分别按各自峰值缩放'),76,1280,24,grey);
  text(t('Your move.','轮到你了。'),76,1370,46,white,600);
  text('BurnRings',1124,1368,28,white,550,400,'right');
  text((ctx.local.partial?t('Partial logs   ·   ','部分记录   ·   '):'')+t('Includes cache   /   Local comparison   ·   Public profile via tokscale.ai','含缓存   /   本地对比   ·   公开资料来自 tokscale.ai'),76,1440,23,grey);
  el(panel,'small',t('Contains both totals and the public handle. This is a local comparison, not an invitation sent to the other user.','包含双方总量及对方公开昵称。只保存图片，不通知对方。'));
  pictureActions(panel,image,()=>'AI-Usage-League-Compare-'+r.key.replace('..','_')+'.png',ctx,t);
}

function compare(root,input,s,r,t,ctx){
  const {local,name}=ctx,self=countRows(local,r),pair=[self,s],sources=[local,input];
  const labels=[t('Me','我'),name],days=pairedDays(self,s);
  const peaks=pair.map(x=>achievements(x).peak);
  const h=by('hero');h.className='duel';
  const head=div(h,'line');
  el(head,'strong',t('Head to head  /  UTC','同期对比  /  UTC'),'eyebrow');
  const actions=div(head,'tools');
  btn(actions,t('Back to usage','返回用量'),ctx.compare);
  if(pair.every(x=>x.total>0))btn(actions,t('Challenge card','双人挑战卡'),()=>duelPoster(pair,days,r,ctx,t),'primary');
  const b=local.boards?.find(x=>x.period===r.key);
  const trial=b?.scores.length&&self.total?1+b.scores.filter(n=>n>self.total).length:null;
  const arena=div(h,'arena');
  const observed=local.rows.reduce((n,x)=>x.date>=r.start&&x.date<=r.end?Math.max(n,x.observed||0):n,0);
  pair.forEach((x,i)=>{
    const side=div(arena,'side');
    side.append(medalIcon('tier_'+(i?3:6),!!x.total));
    const info=div(side);
    const rank=i?ctx.place:trial;
    el(info,'strong',labels[i]+(rank?'  ·  '+(i?'Tokscale ':t('Trial ','试排 '))+'#'+rank:''));
    el(info,'b',x.total?short(x.total):'—').title=num(x.total);
    el(info,'small',x.total?num(x.total)+t(' tokens',' tokens'):t('No records','无记录'));
    if(i?input.updated:observed)el(info,'small',(i?t('Profile ','资料更新 '):t('Last read ','最近采集 '))+stamp(i?input.updated:observed));
  });
  const mid=div(arena,'factor'),larger=Number(s.total>=self.total);
  if(s.total&&self.total){
    el(mid,'small',labels[larger]+' / '+labels[1-larger]);
    el(mid,'b',num(+(pair[larger].total/pair[1-larger].total).toFixed(2))+'×');
    el(mid,'small',t('Gap ','相差 ')+short(Math.abs(s.total-self.total)));
  }else el(mid,'small',t('Insufficient data','记录不足'));
  const note=div(h,'line footnote');
  el(note,'small',t('Days in common ','共同有记录 ')+days.filter(x=>x.values.every(Boolean)).length+t(' · includes cache',' 天 · 含缓存')+(local.partial?t(' · partial logs',' · 部分记录'):''));
  if(ctx.snapshot)el(note,'small',ctx.snapshot);
  if(!days.length)return;
  const panel=div(root,'block race'),top=div(panel,'line');
  el(top,'h3',t('Daily tokens','每日用量'));
  const controls=div(top,'tools');
  const buttons=[t('Own peak %','各自峰值占比'),t('Tokens','实际用量')].map((label,i)=>btn(controls,label,()=>{relative=!i;plot();}));
  let relative=true,index=days.length-1;
  const legend=div(panel,'line'),plotBox=div(panel,'plot'),canvas=el(plotBox,'canvas');
  const slider=el(plotBox,'input');slider.type='range';slider.min=0;slider.max=index;slider.value=index;
  slider.setAttribute('aria-label',t('Inspect day','查看日期'));
  const axis=div(panel,'line axis'),detail=div(panel,'pair');
  const first=Date.parse(days[0].date),last=Date.parse(days.at(-1).date);
  const pos=d=>last===first ? 0.5 : (Date.parse(d.date)-first)/(last-first);
  const models=sources.map(data=>{
    const dates=new Map();
    for(const row of data.rows){
      if(row.date<r.start||row.date>r.end)continue;
      if(!dates.has(row.date))dates.set(row.date,[]);
      dates.get(row.date).push(row);
    }
    return new Map([...dates].map(([date,rows])=>[date,countRows({rows},r).models[0]]));
  });
  function plot(){
    const palette=themePalette(),colors=palette.duelColors;
    buttons.forEach((b,i)=>b.setAttribute('aria-pressed',relative===(i===0)));
    const w=canvas.clientWidth,height=canvas.clientHeight;
    canvas.width=w*2;canvas.height=height*2;
    const c=canvas.getContext('2d');c.scale(2,2);
    const x=d=>6+pos(d)*(w-12),y=(d,i)=>height-8-(height-16)*d.values[i]/(relative?peaks[i]:Math.max(...peaks));
    c.strokeStyle=palette.duelGrid;
    for(let j=0;j<=4;j++){const v=8+(height-16)*j/4;c.beginPath();c.moveTo(0,v);c.lineTo(w,v);c.stroke();}
    const focus=days[index];
    c.strokeStyle=palette.duelFocus;c.setLineDash([3,4]);c.beginPath();c.moveTo(x(focus),0);c.lineTo(x(focus),height);c.stroke();c.setLineDash([]);
    legend.replaceChildren();axis.replaceChildren();detail.replaceChildren();
    labels.forEach((name,i)=>{
      const cap=el(legend,'strong','●  '+name+'   '+(relative?t('Peak ','峰值 '):'')+short(relative?peaks[i]:pair[i].total));
      cap.style.color=colors[i];
      const gradient=c.createLinearGradient(0,0,0,height);
      gradient.addColorStop(0,colors[i]+'49');gradient.addColorStop(1,colors[i]+'00');
      c.strokeStyle=c.fillStyle=colors[i];c.lineWidth=2;
      let prev;
      for(const d of days){
        if(!d.values[i]){prev=null;continue;}
        if(prev&&Date.parse(d.date)-Date.parse(prev.date)===unit){
          c.beginPath();c.moveTo(x(prev),y(prev,i));c.lineTo(x(d),y(d,i));c.stroke();
          c.lineTo(x(d),height-8);c.lineTo(x(prev),height-8);c.fillStyle=gradient;c.fill();c.fillStyle=colors[i];
        }
        c.beginPath();c.arc(x(d),y(d,i),d===focus?5:1.9,0,Math.PI*2);c.fill();prev=d;
      }
      const box=div(detail,'reading'),v=focus.values[i];
      el(box,'strong',name+'   '+(v?num(v):'—')).style.color=colors[i];
      const model=v?models[i].get(focus.date):null;
      el(box,'small',v?rate(v,peaks[i])+t(' of peak',' 峰值')+(model?'   ·   '+model.name:''):t('No record','当日无记录'));
    });
    el(axis,'small',days[0].date.slice(5));el(axis,'strong',focus.date+' UTC');el(axis,'small',days.at(-1).date.slice(5));
    slider.setAttribute('aria-valuetext',focus.date+' '+detail.innerText);
  }
  slider.oninput=()=>{index=Number(slider.value);plot();};
  function inspect(e){
    const box=canvas.getBoundingClientRect(),u=(e.clientX-box.left-6)/(box.width-12);
    const next=days.reduce((best,d,j)=>Math.abs(pos(d)-u)<Math.abs(pos(days[best])-u)?j:best,0);
    if(next!==index){index=next;slider.value=index;plot();}
  }
  slider.onpointerdown=e=>{e.preventDefault();slider.focus({preventScroll:true});inspect(e);};
  slider.onpointermove=inspect;slider.onclick=inspect;
  new ResizeObserver(plot).observe(canvas);
  plot();
  const box=div(root,'block');
  function line(label,values){
    const row=div(box,'versus');el(row,'span',label);
    values.forEach(v=>el(row,'strong',v??'—'));
  }
  line(t('Period','所选时段'),labels);
  line(t('Active days','活跃天数'),pair.map(x=>x.days.length||'—'));
  line(t('Daily avg · active','活跃日均'),pair.map(x=>x.total?short(x.total/x.days.length):'—'));
  line(t('Best streak','最长连续天数'),pair.map(x=>achievements(x).best||'—'));
  line(t('Peak day','峰值日期'),pair.map((x,i)=>x.days.find(d=>d[1]===peaks[i])?.[0]));
  const mixes=pair.map((x,i)=>breakdown(sources[i].mix??sources[i].rows,r,x.total));
  line(t('Cache read','缓存读取'),mixes.map((m,i)=>m?rate(m.parts[2],pair[i].total):'—'));
  line(t('Top model','首选模型'),pair.map(x=>x.models[0]?.name));
  line(t('Top tool','主要工具'),pair.map(x=>sourceName(x.agents[0]?.name)));
  const grid=div(root,'grid');
  pair.forEach((stats,i)=>{
    const box=div(grid,'block');el(box,'h3',labels[i]);table(box,stats.models,t);
    el(box,'h3',t('Tools','工具'));table(box,stats.agents.map(x=>({...x,name:sourceName(x.name)})),t);
  });
}
function hasCloud(input,r){
  return input.rows.some(x=>x.device==='cloud'&&x.date>=r.start&&x.date<=r.end);
}
function deviceLabel(id,t){
  if(id==='cloud')return t('Synced devices','同步设备');
  return !id||id==='local'?t('Local','本机'):id;
}
function devices(root,rows,r,t){
  const ids=[...new Set(rows.map(x=>x.device??'local'))];
  const total=rows.reduce((s,x)=>s+x.total,0);
  const grid=div(root,'grid');
  for(const id of ids){
    const records=rows.filter(x=>(x.device??'local')===id);
    const s=countRows({rows:records},r),panel=div(grid,'block');
    const top=div(panel,'line');
    el(top,'h2',id==='local'?t('This device','本机'):deviceLabel(id,t));el(top,'strong',rate(s.total,total),'mint');
    const seen=records.reduce((n,x)=>Math.max(n,x.observed??0),0);
    statsLine(panel,[[t('Tokens','Tokens'),short(s.total)],[t('Active days','活跃天数'),s.days.length],[t('Models','模型'),s.models.length]]);
    el(panel,'small',t('Last activity ','最近活跃 ')+s.days.at(-1)[0]+(seen?' · '+stamp(seen):''));
    for(const a of s.agents){
      const item=el(panel,'details',undefined,'details');
      el(item,'summary',sourceName(a.name)+' · '+short(a.value)+'  /  '+rate(a.value,s.total));
      table(item,countRows({rows:records.filter(x=>x.source===a.name)},r).models,t);
    }
  }
  if(rows.length)trend(root,rows.map(x=>({...x,model:deviceLabel(x.device,t)})),t);
  if(ids.length===1&&ids[0]==='local')el(root,'p',t('Only local usage is available for this period. Synced devices contribute automatically when they have token records.','本期仅有本机用量。收到其他设备的 Token 记录后会自动合并。'));
}
// Tokscale graph v4 uses five disjoint counters. Keep only date, client and
// total. Never add imported counters to Dashboard rows or pass them to ranks.
const auditNames={codex:'Codex',claude:'Claude Code',kimi:'Kimi','antigravity-cli':'Antigravity CLI'};
const auditAliases=Object.assign(Object.create(null),{
  'Codex':'codex','Claude Code':'claude','Kimi':'kimi','Kimi Code':'kimi',
  antigravity:'antigravity-cli'
});
const auditSource=source=>auditAliases[source]??source;
export function parseAuditGraph(data){
  if(!Array.isArray(data?.contributions)||data.contributions.length>20000||
     !data.meta||!data.summary)throw Error('graph');
  const rows=[],dates=new Set();
  let total=0,ignored=0;
  const count=n=>{
    if(!Number.isSafeInteger(n)||n<0)throw Error('counter');
    return n;
  };
  for(const d of data.contributions){
    if(!d||typeof d!=='object'||typeof d.date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(d.date)||
       !Number.isFinite(Date.parse(d.date))||day(Date.parse(d.date))!==d.date||dates.has(d.date)||!Array.isArray(d.clients))throw Error('date');
    dates.add(d.date);
    const daily=new Map();
    let subtotal=0;
    for(const x of d.clients){
      if(!x||typeof x!=='object'||typeof x.client!=='string'||!x.client||!x.tokens||typeof x.tokens!=='object')throw Error('client');
      const n=['input','output','cacheRead','cacheWrite','reasoning'].reduce((v,k)=>v+count(x.tokens[k]),0);
      subtotal=count(subtotal+n);
      if(!Object.hasOwn(auditNames,x.client)){ignored+=n;continue;}
      daily.set(x.client,(daily.get(x.client)??0)+n);
    }
    if(!d.totals||typeof d.totals!=='object'||subtotal!==count(d.totals.tokens))throw Error('day total');
    total=count(total+subtotal);
    for(const [source,value] of daily)if(value)rows.push({source,date:d.date,total:value});
  }
  if(!rows.length||total!==count(data.summary.totalTokens))throw Error('total');
  return {rows,ignored};
}

export function auditRows(rows,graph,r,filter=''){
  const groups=new Map();
  const get=(date,source)=>{
    const key=date+'/'+source;
    if(!groups.has(key))groups.set(key,{date,source,observed:0,left:null,right:null,missing:0,different:0,resets:0,compared:0});
    return groups.get(key);
  };
  const accept=(d,s)=>d>=r.start&&d<=r.end&&(filter?filter===s:graph?Object.hasOwn(auditNames,s):s==='codex');
  for(const row of rows){
    const source=auditSource(row.auditSource??row.source);
    if(!accept(row.date,source))continue;
    const x=get(row.date,source);
    x.observed+=row.total;
    if(graph){x.left=x.observed;continue;}
    const a=row.check;
    if(!a){x.missing+=row.total;continue;}
    x.missing+=row.total-a.base;
    if(a.compared){
      x.left=(x.left??0)+a.base;
      x.right=(x.right??0)+a.turns;
    }
    for(const k of ['compared','different','resets'])x[k]+=a[k];
  }
  if(graph)for(const row of graph.rows){
    if(accept(row.date,row.source))get(row.date,row.source).right=row.total;
  }
  const list=[...groups.values()].sort((a,b)=>b.date.localeCompare(a.date)||a.source.localeCompare(b.source));
  let left=0,right=0,observed=0,compared=0,matched=0,changed=0;
  for(const x of list){
    x.delta=x.left==null||x.right==null?null:x.left-x.right;
    if(x.delta!=null){
      left+=x.left;right+=x.right;matched++;compared+=x.compared;
      if(x.delta||x.different)changed++;
    }
    observed+=x.observed;
  }
  return {list,left,right,observed,matched,compared,changed};
}

function auditPanel(root,input,r,t,state){
  const box=div(root,'block audit'),top=div(box,'line'),title=div(top);
  el(title,'small',t('Local','本机')+'   /   '+t('Reconciliation','对账'),'eyebrow');
  el(title,'h3',t('Check token counts','用量对账'));
  const tools=div(top,'tools'),error=el(box,'small');
  error.setAttribute('role','status');error.hidden=true;
  const file=el(box,'input');file.type='file';file.accept='.json,application/json';file.hidden=true;
  const body=div(box,'auditBody');
  file.onchange=async()=>{
    const selected=file.files[0];file.value='';
    if(!selected)return;
    try{
      if(selected.size>20000000)throw Error('size');
      const graph=parseAuditGraph(JSON.parse(await selected.text()));
      if(!box.isConnected)return;
      state.graph=graph;state.external=true;state.filter='';error.hidden=true;draw();
    }catch{
      error.hidden=false;
      error.textContent=t('Use a Tokscale graph JSON under 20 MB with valid daily totals and supported tools. Previous results retained.','请选择 20 MB 以内、日汇总一致且包含已支持工具的 Tokscale graph JSON。原结果已保留。');
    }
  };
  const number=n=>n==null?'—':num(n);
  const signed=n=>n>0?'+'+num(n):number(n);
  function draw(){
    tools.replaceChildren();body.replaceChildren();
    const graph=state.external?state.graph:null;
    btn(tools,t('Codex counters','Codex 双计数'),()=>{state.external=false;state.filter='';draw();}).setAttribute('aria-pressed',!graph);
    if(state.graph)btn(tools,t('Tokscale report','Tokscale 报告'),()=>{state.external=true;draw();}).setAttribute('aria-pressed',!!graph);
    btn(tools,t('Open graph JSON','打开离线报告'),()=>file.click(),'primary');
    if(state.graph)btn(tools,t('Clear report','移除报告'),()=>{state.graph=null;state.filter='';state.external=false;draw();});
    if(graph){
      const panel=div(body,'tools');
      select(panel,[['',t('All supported tools','全部已支持工具')],...Object.entries(auditNames)],state.filter,v=>{state.filter=v;draw();}).setAttribute('aria-label',t('Tool','工具'));
      el(panel,'small',t('Compare dates as recorded. Check timezone, devices and tools before interpreting differences.','按报告原日期匹配。请核对时区、设备范围和工具。'));
      if(graph.ignored)el(panel,'small',t('Excluded unsupported tokens in file · ','文件中未支持工具的用量已排除 · ')+num(graph.ignored));
    }
    const {list,left,right,observed,matched,compared,changed}=auditRows(input.rows,graph,r,state.filter);
    const leftName=graph?'Dashboard':t('Cumulative deltas','累计增量');
    const rightName=graph?'Tokscale':t('Per-turn counts','逐次用量');
    const summary=div(body,'auditStats');
    const metrics=[[leftName,matched?short(left):'—',matched?num(left):null],[rightName,matched?short(right):'—',matched?num(right):null],
      [t('Net difference','净差额'),matched?signed(left-right):'—',null],[graph?t('Local coverage','本机用量覆盖率'):t('Codex coverage','Codex 覆盖率'),rate(left,observed),null]];
    for(const [label,value,exact] of metrics){
      const metric=div(summary);el(metric,'small',label);el(metric,'strong',value);
      if(exact)el(metric,'small',exact);
    }
    const strip=div(body,'line');
    const label=graph?t(' day/tool pairs',' 组日期与工具'):t(' events',' 条事件');
    el(strip,'strong',num(graph?matched:compared)+label+'   ·   '+changed+t(' differing groups',' 组有差异'));
    if(observed>left)el(strip,'small',num(observed-left)+t(' local tokens not compared',' 本机 Token 未覆盖'),'auditGap');
    if(graph&&!matched)el(body,'strong',t('No matching dates and tools. Check the range above.','没有可比的日期和工具，请检查上方统计区间。'),'auditGap');
    el(body,'p',graph?t('Only matching dates and tools enter totals. This file stays in this view and cannot affect your score.','仅合计日期与工具均匹配的记录。报告只留在本窗口，不写入成绩。'):
      t('Two readings of the same Codex events. Both exclude replay. The turn check is independent of the official Tokscale report.','同一批 Codex 日志，去重后分别汇总累计增量和逐次用量。此项不运行 Tokscale。'));
    if(!list.length)el(body,'p',t('No matching records in this range. Try another period.','所选时段暂无对应记录，可切换周期。'));
    const details=el(body,'details',undefined,'details');
    el(details,'summary',t('How to compare with Tokscale offline','如何使用 Tokscale 离线复核'));
    el(details,'p',t('Optional · If you already use Tokscale, select its graph JSON. For Codex on macOS, the following uses UTC and reads local files only. Dashboard never runs this command.','可选 · 选择已有的 Tokscale graph JSON。以下示例只读本地 Codex 日志，按 UTC 生成报告。Dashboard 不会执行这条命令。'));
    el(details,'pre','TZ=UTC tokscale graph --offline --client codex --output report.json');
    el(details,'small',t('Reports can contain private metadata. Keep them local. Only dates, supported tools and counts are used.','报告可能包含私人元数据，请保存在本机。核对只取日期、已支持工具及用量。'));
    if(!list.length)return;
    const only=btn(strip,t('Differences & gaps','只看差异与缺口'),()=>{state.only=!state.only;draw();});
    only.setAttribute('aria-pressed',!!state.only);
    const table=div(body,'auditTable'),head=div(table,'auditLine');
    for(const label of [t('Date / tool','日期 / 工具'),leftName,rightName,t('Difference','差额')])el(head,'small',label);
    const peak=list.reduce((n,x)=>Math.max(n,x.left??0,x.right??0),1);
    const visible=list.filter(x=>!state.only||x.different||x.missing||x.delta!==0||x.resets);
    if(!visible.length)el(table,'p',t('No differences or gaps in this sample.','可比样本中没有差异或缺口。'));
    function page(start){
      for(const x of visible.slice(start,start+31)){
        const d=el(table,'details'),line=el(d,'summary',undefined,'auditLine');
        const key=div(line);
        el(key,'b',x.date);
        el(key,'small',auditNames[x.source]+(x.missing?t(' · partial',' · 部分'):x.different?t(' · inspect',' · 查看差异'):''));

        for(const n of [x.left,x.right]){
          const cell=div(line);
          el(cell,'span',n==null?'—':short(n)).title=number(n);
          if(n!=null){const bar=el(cell,'meter');bar.max=peak;bar.value=n;}
        }
        el(line,'strong',x.delta==null?'—':signed(x.delta),x.delta||x.different||x.missing?'drift':'');
        el(d,'p',leftName+' '+number(x.left)+'   /   '+rightName+' '+number(x.right));
        if(x.delta==null)el(d,'p',t('A side has no comparable data. Excluded from the difference.','缺少一侧可比记录，未计入差额。'));
        if(!graph){
          if(x.missing)el(d,'p',t('Missing turn counts or snapshot rows that could not be verified. The original total is unchanged.','缺少逐次计数，或原快照对应的记录无法复核。保留原成绩。'));
          el(d,'p',x.compared+t(' checked · ',' 条已核对 · ')+x.different+t(' different · ',' 条增量不一致 · ')+x.resets+t(' counter drops · ',' 次计数回退 · ')+num(x.missing)+t(' tokens unverified',' Token 未复核'));
          if(x.different)el(d,'p',t('Missed events or revised cumulative counters can explain a gap. Neither value replaces your score.','日志缺行或累计值重写都可能导致差异。对账不会改写原成绩。'));
        }
      }
      if(start+31<visible.length){const next=btn(table,t('More','更多'),()=>{next.remove();page(start+31);});}
    }
    page(0);
  }
  draw();
}

// In place of a page of dashes: what fills it, and the button that does.
function firstRead(root,data,t){
  if(data.loading){
    const pending=div(root,'block report-pending');
    pending.setAttribute('role','status');
    el(pending,'small',t('Reading selected local logs…','正在读取所选的本机日志…'),'read-progress');
    const metrics=div(pending,'pending-metrics');
    metrics.setAttribute('aria-hidden','true');
    for(let i=0;i<3;i++){
      const metric=div(metrics);
      div(metric,'skeleton skeleton-big');
      div(metric,'skeleton skeleton-bar');
    }
    return;
  }
  if(data.native || window.parent!==window){
    const empty=div(root,'block tools');
    el(empty,'small',data.scanned
      ?t('No matching counters found. Check source and log settings.','没有找到匹配的统计。请检查来源和日志设置。')
      :t('No records','暂无记录'));
    btn(empty,t('Check sources','查看来源'),data.readLogs);
    return;
  }
  const panel=div(root,'block first');
  el(panel,'h2',t('Your own usage goes here','这里显示你自己的用量'));
  el(panel,'p',data.scanned?t('No matching counters found. Check source and log settings.','没有找到匹配的统计。请检查来源和日志设置。'):
    t('Choose the tools to read: daily totals, models, streaks and achievements come from their logs. Everything stays on this device.','选择要读取的工具：每日总量、模型、连续天数和成就都来自它们的日志。所有数据只留在本机。'));
  btn(panel,t('Read local logs','读取本机日志'),data.readLogs,'primary');
}

function profileView(root,input,r,t,mode,s,ctx){
  const rows=input.rows.filter(x=>x.date>=r.start&&x.date<=r.end&&x.total>0);
  if(mode==='compare')return compare(root,input,s,r,t,ctx);
  identity(input,s,r,t,ctx);
  const tools=div(root,'tools subtabs');
  const views=[['usage',t('Overview','概览')],['history',t('History','每日记录')]];
  if(!ctx.member)views.push(['models',t('Model details','模型明细')],['awards',t('Achievements','成就')]);
  if(ctx.self)views.push(['devices',t('Devices','设备')]);
  for(const [key,title] of views){
    btn(tools,title,()=>ctx.switch(key)).setAttribute('aria-pressed',(mode==='audit'?'history':mode)===key);
  }

  if(mode==='audit'&&ctx.self){
    btn(root,t('‹ Daily history','‹ 每日记录'),()=>ctx.switch('history'));
    return auditPanel(root,input,r,t,ctx.audit);
  }
  if(mode==='models'&&!rows.length){
    const empty=div(root,'tools');
    el(empty,'p',t('No model data','无模型记录'));
    btn(empty,t('Model catalog','模型库'),()=>openCatalog(ctx.readCatalog,t));
    return;
  }
  if(!s.days.length){el(root,'p',t('No daily records for this selection.','当前选择没有每日明细。'));return;}
  if(mode==='devices')return devices(root,rows,r,t);
  if(mode==='awards')return medals(root,s,t,true,input,r);
  if(mode==='models'){
    modelPanel(root,rows,t,'model',50,ctx.readCatalog);modelPanel(root,rows,t,'source',50);return;
  }
  const open=d=>dayDetails(modal(d),input,d,t,ctx.readCatalog);
  if(mode==='history'){
    const box=div(root,'block'),top=div(box,'line');
    el(top,'h3',t('Daily history','每日用量记录'));
    const retained=new Set((input.retainedDates??[]).filter(d=>d>=r.start&&d<=r.end));
    if(ctx.self){
      if(retained.size)el(box,'p',num(retained.size)+(single(retained.size)?t(' day includes saved counters.',' 天含本机留存的统计。'):t(' days include saved counters.',' 天含本机留存的统计。')));
      const issues=rows.reduce((n,x)=>n+(x.check?.different??0),0);
      if(issues||ctx.audit.graph)btn(top,t('Inspect counters','检查记录')+' · '+issues,()=>ctx.switch('audit'));
    }
    const body=div(box);
    const groups=new Map();
    for(const x of rows){
      if(!groups.has(x.date))groups.set(x.date,[]);
      groups.get(x.date).push(x);
    }
    const search=el(top,'input');search.type='search';search.placeholder=t('Date, model or tool','日期、模型或工具');
    const daily=new Map(input.mix?.map(x=>[x.date,x]));
    function draw(order){
      const needle=search.value.trim().toLowerCase();
      body.replaceChildren();
      const sorted=s.days.filter(([d])=>d.includes(needle)||groups.get(d)?.some(x=>(x.model+' '+sourceName(x.source)).toLowerCase().includes(needle))).reverse();
      if(!sorted.length)el(body,'small',t('No matches','没有匹配项'));
      if(order==='peak')sorted.sort((a,b)=>b[1]-a[1]);
      const peak=achievements(s).peak;
      let offset=0;
      function page(){
        for(const [date,value] of sorted.slice(offset,offset+31)){
          const row=btn(body,'',()=>open(date),'dayline');
          const top=countRows({rows:groups.get(date)??[]},r).models[0];
          el(row,'span',date);const stat=daily.get(date);
          el(row,'small',[retained.has(date)?t('Saved','留存'):'',top?.name??'—',Number.isFinite(stat?.cost)?'$'+stat.cost.toFixed(2):'',Number.isFinite(stat?.messages)?num(stat.messages)+messageWord(stat.messages,t):''].filter(Boolean).join(' · '));
          const m=el(row,'meter');m.max=peak;m.value=value;el(row,'strong',num(value)+'  ›');
        }
        offset+=31;
        if(offset<sorted.length){const more=btn(body,t('More','更多'),()=>{more.remove();page();});}
      }
      page();
    }
    const order=select(top,[['new',t('Newest','最近')],['peak',t('Most tokens','用量最高')]],'new',draw);
    order.setAttribute('aria-label',t('Sort by','排序方式'));search.oninput=()=>draw(order.value);draw('new');return;
  }
  const part=div(root,'tokscale-grid'),leftCol=div(part,'stack'),rightCol=div(part,'stack');
  const inspect=d=>{
    dayDetails(selected,input,d,t,ctx.readCatalog);
    selected.scrollIntoView({block:'nearest'});
  };
  calendar(leftCol,s.days,t,inspect,r);
  const selected=div(leftCol,'block dayFocus');
  dayDetails(selected,input,s.days.at(-1)[0],t,ctx.readCatalog);
  if(rows.length){
    trend(rightCol,rows,t,inspect);
    usageDetailsCard(rightCol,input,rows,s,r,t,ctx.readCatalog);
    mixPanel(rightCol,input.mix??rows,r,s,t,input.stats);
    if(input.devices?.length)devicesTable(root,input.devices,t);
    medals(root,s,t,false,input,r);
    const grid=div(root,'grid');modelPanel(grid,rows,t,'model',10,ctx.readCatalog);modelPanel(grid,rows,t,'source');
  }else{
    chart(rightCol,s.days,t);
    if(input.devices?.length)devicesTable(root,input.devices,t);
  }
}

// Returns the function that redraws the page once the collector has other
// public standings, or has begun or ended a download of them.
// One read per UTC period across tab switches, re-renders and scan updates.
// Keep the last successful result visible during a refresh. Failures wait for
// a manual retry or a later visit, rather than starting a render/read loop.
export function publicBoards(read, redraw, now = Date.now) {
  const cache = new Map();
  return (key, refresh = false) => {
    const saved = cache.get(key);
    if (saved && (saved.loading || (!refresh && now() - saved.updated < 60000))) return saved;
    const entry = { loading: true, result: saved?.result };
    if (cache.size >= 12 && !saved) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
    Promise.resolve().then(() => read(key)).then(
      result => { entry.result = result; },
      () => { entry.failed = true; },
    ).finally(() => {
      entry.loading = false;
      entry.updated = now();
      if (cache.get(key) === entry) redraw(key);
    });
    return entry;
  };
}

export const boardPeriods=['today','week','month','previous'];

// Use the same snapshot shape and integrity bounds as the collector's daily
// boards. A custom week spans several live pages. Do not rank a partial or
// inconsistent response, even if the missing page appears below our score.
export function weeklyBoard(read,redraw,now=Date.now){
  let current;
  async function collect(entry,range,retry=true){
    const scores=[],names=[],costs=Object.create(null),avatars=Object.create(null),seen=new Set();
    const dates=range.start+'_'+range.end;
    const limit=100;
    let count,pages=1;
    for(let n=1;n<=pages;n++){
      if(entry!==current||day(now())!==range.end)throw Error('Expired week');
      const {period,sortBy,pagination:p,users}=await read(dates,n);
      if(n===1){
        count=p.totalUsers;
        if(!Number.isSafeInteger(count)||count<0||count>20000)throw Error('Invalid board size');
        pages=Math.ceil(count/limit);
      }
      if(period!=='custom'||sortBy!=='tokens'||p.page!==n||p.limit!==limit||!Array.isArray(users))throw Error('Invalid page');
      // A live board can change between pages. Restart once from the top
      // rather than mix counts, handles or scores from different revisions.
      if(p.totalUsers!==count||p.totalPages!==pages||users.length!==Math.min(limit,count-scores.length)){
        if(n>1&&retry)return collect(entry,range,false);
        throw Error('Inconsistent pages');
      }
      for(const {username,totalTokens,totalCost,avatarId} of users){
        if(typeof username!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(username)||
          !Number.isSafeInteger(totalTokens)||totalTokens<0)throw Error('Invalid ranking');
        if(seen.has(username.toLowerCase())||totalTokens>(scores.at(-1)??Infinity)){
          if(n>1&&retry)return collect(entry,range,false);
          throw Error('Inconsistent ranking');
        }
        seen.add(username.toLowerCase());
        names.push(username);
        scores.push(totalTokens);
        if(Number.isFinite(totalCost)&&totalCost>=0)costs[username]=totalCost;
        if(typeof avatarId==='string'&&/^\d{1,16}$/.test(avatarId))avatars[username]=avatarId;
      }
    }
    const fetched=now();
    if(entry===current&&day(fetched)===range.end)entry.result={period:range.key,names,scores,costs,avatars,fetched};
  }
  // Retain one complete week in memory. Scan updates, profile navigation and
  // tab changes share the pending read. A pause also stops subsequent pages.
  return {
    get(range,refresh=false){
      const prior=current?.key===range.key?current:null;
      if(prior&&(prior.loading||(!refresh&&now()-prior.updated<15*60000)))return prior;
      const entry=current={key:range.key,loading:true,result:prior?.result};
      collect(entry,range).catch(()=>{entry.failed=true;}).finally(()=>{
        entry.loading=false;
        entry.updated=now();
        if(current===entry)redraw();
      });
      return entry;
    },
    get snapshot(){return current?.result;},
    clear(){current=null;},
  };
}

export function mount(data,db,service) {
  const readCatalog=catalogReader(db);
  const scope=by('scope'),root=by('view'),nav=by('nav');
  // The app names the language. In a browser it is the one chosen here before, or
  // else the first that its user reads.
  let language=data.language?pickLanguage([data.language]):chosenLanguage()??pickLanguage(navigator.languages);
  const t=(a,b)=>translator(language)(a,b);
  // The day is read whenever it is needed: a view left open over midnight UTC moves on with it.
  const today=()=>byCalendar()?ownDay(Date.now()):day(Date.now());
  // The app opens the card of a period straight away; otherwise the month comes first.
  let tab=['boards','circles'].includes(data.initialTab)?data.initialTab:'tracker';
  // Only your own usage follows the calendar here. Boards, circles and the
  // public profiles compared with it are all by UTC day.
  // So are the counters, which are checked against a graph kept that way.
  let person,mode='usage';
  const byCalendar=()=>tab==='tracker'&&!person&&mode!=='audit';
  let preset=data.card??'month',start=today().slice(0,7)+'-01',end=today();
  // Profiles have their own temporary range. Each main view remembers its last selection.
  const periods={tracker:'month',boards:'month',circles:'month'};
  let usageMode=data.initialTab==='history'?'history':'usage';
  mode=usageMode;
  function navigate(next){
    if(tab===next)return;
    periods[tab]=preset;
    if(tab==='tracker')usageMode=mode;
    tab=next;
    preset=periods[tab];
    mode=tab==='tracker'?usageMode:'usage';
    render();
  }
  const showMode=running=>{
    by('mode').textContent=running?t('Live circles','圈子自动更新'):t('No automatic submissions','不自动投稿');
  };
  const circles=service.watchCircles?.(data,data.circleHost??{},showMode);
  let selectedCircle;
  let board,personal='local';
  try{
    const choice=localStorage.getItem('league-human-board');
    if(['local','open'].includes(choice))board=choice;
  }catch{/* session only */}
  let kind='humans',revision=0;
  const humanBoard=()=>board??(data.downloads?.enabled||data.downloads?.pending?'local':'open');
  const sourceFor=()=>kind==='groups'?'open':kind==='humans'?humanBoard():personal;
  const openBoard=publicBoards(key=>service.read(key),key=>{
    if(!person&&tab==='boards'&&sourceFor()==='open'&&key===rangeFor(preset,Date.now(),start,end)?.key)render();
  });
  const weekly=weeklyBoard(service.page,()=>{
    if(!person&&tab==='boards'&&kind==='humans'&&sourceFor()==='local'&&preset==='week')render();
  });
  const close=()=>document.querySelector('dialog').close();
  by('dismiss').onclick=close;
  languageMenu(by('lang'),language,!data.language,code=>{language=code;render();});
  by('credits').onclick=()=>{
    const panel=modal(t('Open source & data','开源与数据来源'));
    el(panel,'h2','BurnRings  ·  MIT');
    linkText(panel,'https://github.com/0xBigotry7/burnrings');
    el(panel,'h3','Tokscale  /  Junho Yeo & contributors');
    el(panel,'p',t('Public standings and profiles via tokscale.ai. Independent local comparison. Optional graph import tested with CLI 4.26.1. No bundled Tokscale runtime.','公开榜单和个人资料来自 tokscale.ai。试排在本机完成。离线报告已用 CLI 4.26.1 验证，本应用独立开发，未打包 Tokscale 运行时。'));
    linkText(panel,'https://github.com/junhoyeo/tokscale');
    el(panel,'p','CLI / Core MIT   ·   Web AGPL-3.0');
    if(!person&&data.rows.length)btn(panel,t('Open offline diagnostics','打开离线诊断'),()=>{close();switchMode('audit');});
    withCatalog(panel,readCatalog,t,(slot,catalog)=>{
      el(slot,'small',t('Model catalog','模型库')+' · '+catalog.rev.slice(0,8));
      el(slot,'pre',catalog.credits);
    });
  };
  document.documentElement.classList.toggle('native',!!data.native);
  document.body.classList.toggle('native',!!data.native);
  if(VALID_THEMES.has(data.theme))setAtlasTheme(data.theme,{persist:false,redraw:false});
  const themeBtn=by('theme');
  if(themeBtn){
    const standalone=!data.native&&window.parent===window;
    themeBtn.hidden=!standalone;
    if(standalone){
      syncThemeToggleButton();
      themeBtn.onclick=()=>setAtlasTheme(resolveTheme()==='light'?'dark':'light',{persist:true,redraw:true});
    }
  }
  const audit={filter:''};
  let saved={},savedRange;
  const portraitsUI=portraits(service),profiles=new Map(),races=new Map();
  let refreshCircle;
  function switchMode(next){
    if(!person&&tab!=='tracker'){
      usageMode=next;
      navigate('tracker');
    }else{
      mode=next;
      render();
    }
    window.scrollTo(0,0);
  }
  const avatarCache=new Map();
  function renderProfileAvatar(parent,name,avatarId){
    const tile=el(parent,'span',undefined,'portrait');
    const seed=Array.from(name||'@').reduce((n,ch)=>(n*31+ch.codePointAt(0))>>>0,0);
    tile.style.setProperty('--h',String(160+seed%118));
    tile.textContent=(name||'??').replace(/^@/,'').slice(0,2).toUpperCase();
    // A portrait is a request to GitHub: only after "Load GitHub avatars".
    if(!portraitsUI.on()||!avatarId||!/^\d{1,16}$/.test(avatarId)||!service?.avatar)return;
    const apply=url=>{
      if(tile.isConnected&&typeof url==='string'&&/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url)){
        const img=el(tile,'img');img.alt='';img.src=url;img.onerror=()=>img.remove();
      }
    };
    if(avatarCache.has(avatarId)){apply(avatarCache.get(avatarId));return;}
    service.avatar(avatarId).then(url=>{
      if(avatarCache.size>=150)avatarCache.delete(avatarCache.keys().next().value);
      avatarCache.set(avatarId,url);
      apply(url);
    }).catch(()=>{});
  }
  function loadPublicProfile(p){
    if(p.fetching||!service?.profile||data.downloads?.enabled===false)return;
    p.fetching=true;p.error=false;
    service.profile(p.name.slice(1)).then(raw=>{
      const input=publicDays(raw);
      p.fetching=false;
      if(data.downloads?.enabled===false){p.error=true;if(person===p)render();return;}
      profiles.set(p.name.toLowerCase(),input);
      if(person===p){
        p.input=input;
        if(!p.avatar&&input.avatarId)p.avatar=input.avatarId;
        render();
      }
    }).catch(()=>{
      p.fetching=false;p.error=true;
      if(person===p)render();
    });
  }
  function enter(next){
    const prev=[preset,start,end,window.scrollY];
    person={...next,previous:prev};
    if(!next.local&&!next.member){
      // Keep the UTC interval and placement visible when opening a public row.
      person.input=profiles.get(next.name.toLowerCase());
    }
    mode='usage';
    if(!person.input&&!person.member&&service?.profile)loadPublicProfile(person);
    render();window.scrollTo(0,0);
    // A profile is another view: the keyboard starts at its first control, Back.
    nav.querySelector('button').focus({preventScroll:true});
  }
  function back(){
    const prev=person.previous,restore=person.restore,opened=(person.local?t('You · local','我 · 试排'):person.name)+'  ›';
    [preset,start,end]=prev;
    person=null;mode="usage";render(restore);window.scrollTo(0,prev[3]);
    // The keyboard returns to the row the profile was opened from, if it is drawn again.
    [...root.querySelectorAll('button.person')].find(row=>row.textContent===opened)?.focus({preventScroll:true});
  }
  function member(x,restore){
    const utc=Object.fromEntries(Object.entries(x.history??{}).map(([d,v])=>[d,v*1000]));
    enter({name:x.name,score:x.tokens??x.thousands*1000,input:{rows:[],utc,mix:[]},member:true,restore});
  }
  function render(restore){
    const refocus=holdFocus(nav,scope,root);
    paint(restore);
    refocus();
  }
  function paint(restore){
    const version=++revision;
    lastPaintedTheme=resolveTheme();
    document.documentElement.lang=language;
    document.documentElement.dir=language==='ar'?'rtl':'ltr';
    by('lang').setAttribute('aria-label',t('Language','语言'));
    by('dismiss').setAttribute('aria-label',t('Close','关闭'));
    circles?.listen();
    showMode(circles?.active);
    by('credits').textContent=t('Open source & data','开源与数据来源');
    nav.replaceChildren();scope.replaceChildren();root.replaceChildren();by('hero').replaceChildren();by('hero').className='';
    const tabs=[['tracker',t('My usage','我的用量')],['boards',t('Leaderboards','排行榜')],['circles',t('My circles','我的圈子')]];
    if(person)btn(nav,t('‹ Back','‹ 返回'),back);
    else for(const [id,name] of tabs){
      btn(nav,name,()=>navigate(id)).setAttribute('aria-pressed',tab===id);
    }
    const boardTab=!person&&tab==='boards';
    scope.className=boardTab?'board-range':tab==='circles'&&!person?'circle-range':'';
    const ownTab=!person&&tab==='tracker';
    const wall=byCalendar();
    // A range up to the UTC day that has not begun here ends today.
    if(wall&&end===day(Date.now())&&end>today()){if(start===end)start=today();end=today();}
    const preview=ownTab && data.loading && !data.rows.length && data.previewRows?.length>0;
    const read=preview ? {...data,rows:data.previewRows,retainedDates:data.previewDates,partial:true} : data;
    const visible=wall?ownDays(read,today()):read;
    if(ownTab&&!visible.rows.length&&data.readLogs)return firstRead(root,data,t);
    const presets=[['today',t('Today','今天')],['yesterday',t('Yesterday','昨天')],['week',t('This week','本周')],['lastWeek',t('Last week','上周')],
      ['seven',t('Last 7 days','近 7 天')],['thirty',t('Last 30 days','近 30 天')],['month',t('This month','本月')],
      ['previous',t('Last month','上月')],['year',t('This year','今年')],['all',t('All time','全部历史')],['custom',t('Custom','自定义')]];
    // The page, sort and search of a list are kept for its own period only, so
    // a period chosen inside a profile leaves the list behind it as it was.
    const canSelect=!person||(!person.member&&person.input);
    const quick=boardTab?boardPeriods:tab==='circles'?['today','month']:['today','week','seven','month','previous','thirty','all','custom'];
    if(canSelect)for(const id of quick){
      const label=presets.find(x=>x[0]===id)[1];
      btn(scope,label,()=>{preset=id;render();},'quick').setAttribute('aria-pressed',preset===id);
    }
    if(canSelect&&!boardTab){
      const dropdown=div(scope,'rangeBox');
      el(dropdown,'span',scope.querySelector('.quick[aria-pressed=true]')?(tab==='circles'?t('Other periods','其他时段')+' ▾':t('More ▾','更多 ▾')):presets.find(([id])=>id===preset)[1]+' ▾');
      const menu=select(dropdown,presets,preset,id=>{preset=id;render();});
      menu.setAttribute('aria-label',t('Period','周期'));
      menu.className='rangeMenu';
      menu.title=t('All ranges','全部周期');
    }
    if(canSelect&&!boardTab&&preset==='custom')for(const side of ['from','to']){
      const input=el(scope,'input');input.type='date';input.max=today();input.min='1970-01-01';input.value=side==='from'?start:end;
      input.setAttribute('aria-label',side==='from'?t('Start date','开始日期'):t('End date','结束日期'));input.onchange=()=>{if(side==='from')start=input.value;else end=input.value;render();};
    }
    const r=rangeFor(preset,wall?Date.parse(today()):Date.now(),start,end);
    if(!r){el(root,'p',t('Choose a valid date range ending today or earlier.','请检查起止日期，结束日期不能晚于今天。'));return;}
    const stats=countRows(visible,r);
    const {total,days}=stats;
    const coverage=days.length?t('Observed dates ','实际记录 ')+days[0][0]+' → '+days.at(-1)[0]:t('No records','暂无记录');
    el(scope,'small',(preset==='all'?t('All observed dates','全部已读日期'):r.start+' → '+r.end)+(wall?'':' UTC'));
    // The next change, as the clocks may be set forward or back before it.
    const turn=new Date(Date.parse(day(Date.now()))+unit),west=turn.getTimezoneOffset()>0;
    if(wall&&turn.getTimezoneOffset())el(scope,'small',t('Daily records change over at ','每日记录在本地时间 ')+
      turn.toLocaleTimeString(document.documentElement.lang,{hour:'numeric',minute:'2-digit',numberingSystem:'latn'})+
      (west?t(' here. What comes after that still counts as today.',' 换日，之后的用量当天仍算在今天。')
        :t(' here. Until then, new usage counts as the day before.',' 换日，在此之前的新用量算在前一天。')),'advice');
    // The names in quotation marks are controls of the report page, which is in English.
    if((!person||person.local)&&data.since&&r.start<data.since)el(scope,'small',t('Local logs were read from ','本地日志从 ')+data.since+t(' on. For earlier days, read them again with “Include all retained logs”.',' 起读取。要看更早的日期，请勾选“Include all retained logs”后重新读取。'),'advice');
    const note=(visible.retainedDates?.some(d=>d>=r.start&&d<=r.end)?t('Includes saved days · ','含历史留存 · '):'')+((preview&&data.previewSaved?data.previewPartial:data.partial)?t('Partial logs · ','部分记录 · '):'')+coverage;

    const local=weekly.snapshot?.period===r.key?{...visible,boards:[weekly.snapshot,...(visible.boards??[])]}:visible;
    const own={audit,readCatalog,self:true,preview,local,switch:switchMode,note,race:races.get(r.key)};
    if(person){
      const p=person;
      if(!p.input){
        hero('Tokscale  /  '+p.name,num(p.score),
          p.error
            ?t('Profile unavailable. Check download settings or try again later.','资料暂不可用，请检查联网设置或稍后再试。')
            :t('Loading full Tokscale profile, contribution graph, models and devices…','正在加载 Tokscale 完整资料、贡献热力图、模型与设备明细…'));
        if(p.fetching){
          const sk=div(root,'block');
          sk.setAttribute('role','status');sk.setAttribute('aria-label',t('Reading…','读取中…'));
          el(sk,'div',undefined,'skeleton skeleton-big');
          el(sk,'div',undefined,'skeleton skeleton-bar');
        }else{
          btn(root,t('Read public history','读取公开历史'),()=>{p.error=false;loadPublicProfile(p);render();},'primary');
        }
        const snaps=div(root,'grid');
        for(const b of local.boards??[]){
          const i=b.names.indexOf(p.name.slice(1));
          if(i!==-1){
            const item=div(snaps,'item');
            el(item,'small',b.period+' UTC','eyebrow');
            el(item,'b',short(b.scores[i]));
            el(item,'small',num(b.scores[i])+t(' tokens',' tokens'));
          }
        }
        return;
      }
      const personal=countRows(p.input,r);
      if(p.member)personal.total=p.score;
      const snapshot=!p.member&&p.key===r.key?t('Board snapshot ','榜单快照 ')+short(p.score)+' · '+stamp(p.fetched):'';
      const avatarId=p.avatar||p.input.avatarId;
      const context=p.local?own:{
        autoAvatar:parent=>renderProfileAvatar(parent,p.input.name||p.name,avatarId),
        member:!!p.member,
        snapshot,name:p.name,local,switch:switchMode,place:p.key===r.key?p.place:(r.id==='all'?p.input.lifetimeRank:undefined),
        compare:p.member?null:()=>switchMode(mode==='compare'?'usage':'compare'),
        note:p.member?(personal.days.length?t('Shared daily totals · up to 31 dates, rounded down to 1K','自愿分享的每日用量 · 最多 31 天，向下取整到千'):t('Daily history not shared','成员未分享每日明细')):
          snapshot||t('Public profile','公开资料')
      };
      return profileView(root,p.input,r,t,mode,personal,{...context,readCatalog,comparing:mode==='compare'});
    }
    const api={restore:restore??selectedCircle,circles,selectRoom:id=>{selectedCircle=id;},member,root,btn,el,div,select,modal,close,t,single,hero,table,standings:standingsGrid,short,num,r,stats,partial:data.partial,render,valid:()=>version===revision,
      // A circle opened here tells the share card whether the next place is close.
      standing:(scores,score)=>{const race=closeRace(scores,score,days.length||1);if(race)races.set(r.key,race);else races.delete(r.key);}};
    if(tab==='circles'){
      api.currentPeriod=()=>rangeFor(preset,Date.now(),start,end)?.key;
      api.showPeriod=id=>{preset=id;render();};
      api.ribbon=ribbon;
      refreshCircle=()=>api.updateLocal?.(countRows(data,r),data.partial||data.loading);
      return service.manage(api);
    }
    const rowsFor=k=>stats[k].map(x=>({...x,name:k==='agents'?(agents[x.name]??x.name):x.name}));
    if(ownTab)return profileView(root,visible,r,t,mode,stats,own);
    const bar=div(root,'tools');
    const kinds={humans:t('Humans','用户'),models:t('Models','模型'),agents:t('Agents','工具'),groups:t('Public circles','公开圈子榜')};
    for(const [k,title] of Object.entries(kinds)){
      btn(bar,title,()=>{kind=k;render();}).setAttribute('aria-pressed',kind===k);
    }
    // Groups exist on Open League only. The board chosen for the other lists is kept for them.
    const source=sourceFor();
    const choices=[['open',t('Open League · voluntary','公开联赛 · 自愿参加')]];
    if(kind!=='groups')choices.unshift(['local',kind==='humans'?'Tokscale':t('My usage','我的用量')]);
    select(bar,choices,source,v=>{
      if(kind==='humans'){
        board=v;
        try{localStorage.setItem('league-human-board',v);}catch{/* session only */}
      }else personal=v;
      render();
    }).setAttribute('aria-label',t('Board','榜单'));
    if(kind==='groups')btn(bar,t('My circles','我的圈子'),()=>navigate('circles'));
    if(source==='local' && kind!=='humans'){
      const rows=rowsFor(kind);
      hero(t('Personal · tokens','本机 · Token'),rows.length?rows[0].name:'—',note,[[t('Observed','已记录'),short(rows.reduce((s,x)=>s+x.value,0))]]);
      const values=kind==='models'?stats.models:stats.agents;
      const column=kind==='models'?'model':'source';
      const records=data.rows.filter(x=>x.date>=r.start&&x.date<=r.end&&x.total>0);
      rows.forEach((item,i)=>{
        const match=records.filter(x=>x[column]===values[i].name);
        const detail=countRows({rows:match},r);
        item.note=detail.days.length+(single(detail.days.length)?t(' active day · ',' 天 · '):t(' active days · ',' 天 · '))+(kind==='models'?sourceName(detail.agents[0]?.name):detail.models[0]?.name);
        if(match.length)item.open=()=>inspectUsage(item.name,match,t,kind==='models'?readCatalog:undefined);
      });
      standingsGrid(root,rows,t,kind);return;
    }
    if(source==='local'){
      const downloads=data.downloads;
      // On Monday the UTC day snapshot already covers this week.
      const daily=data.boards?.find(b=>b.period===r.key);
      const week=r.id==='week'&&downloads?.enabled&&!daily?weekly.get(r):null;
      const b=daily??week?.result;
      const size=b?.scores.length;
      const rank=total && size ? 1+b.scores.filter(v=>v>total).length:null;
      hero('Tokscale  /  '+t('local estimate','本地试排'),rank?'#'+rank+' / '+(size+1):'—',
        week?.failed?t('Check public downloads or try later.','请检查榜单下载设置或稍后重试。'):
        size?note:week?.loading||downloads?.busy?t('Downloading public standings…','正在下载公开榜单…'):
        week?t('No records','暂无记录'):
        downloads?.undecided?t('Download the public standings from tokscale.ai once a day to compare with them here? Nothing of yours is sent. Tokscale sees your IP address.','要每天从 tokscale.ai 下载一次公开榜单，在本机对比吗？不会发送你的任何数据，Tokscale 能看到你的 IP 地址。'):
        downloads?.enabled===false?t('Public downloads are paused, so there is no snapshot.','公开榜单下载已暂停，因此没有快照。'):
        t('No snapshot for this period yet. Public standings are downloaded once a day.','该周期暂无快照。公开榜单每天下载一次。'),
        [[hasCloud(visible,r)?t('Synced usage','同步用量'):t('Local tokens','本机用量'),total?short(total):'—'],[t('Public accounts','公开账号'),size??'—'],[t('Board tokens','全榜用量'),size?short(b.scores.reduce((sum,n)=>sum+n,0)):'—']]);
      if(downloads?.enabled===false){
        const answer=div(root,'tools');
        btn(answer,downloads.undecided?t('Download daily','每天下载'):t('Resume daily downloads','恢复每日下载'),()=>data.download('on'),'primary');
        if(downloads.undecided)btn(answer,t('Not now','暂不'),()=>data.download('off'));
      }
      if(week){
        by('hero').querySelector('p').setAttribute('role','status');
        if(week.failed||(!size&&!week.loading))btn(root,t('Refresh public standings','刷新公开榜单'),()=>{
          weekly.get(r,true);render();
        },'primary');
      }else if(!size&&downloads?.enabled&&!downloads.busy){
        // The collector does not carry out a refresh within two minutes of the last one.
        const rest=downloads.last+120000-Date.now();
        btn(root,t('Refresh public standings','刷新公开榜单'),()=>data.download('refresh'),'primary').disabled=rest>0;
        if(rest>0)setTimeout(()=>{if(version===revision)render();},rest);
      }
      if(size){
        const rows=snapshotRows(b).map(({name,value,place})=>({
          name:name?'@'+name:t('Name not cached','未缓存昵称'),value,place,
          cost:b.costs?.[name],avatar:b.avatars?.[name],portrait:name?portraitsUI.icon:null,
          note:total?(value>total?'+':value<total?'−':'')+short(Math.abs(value-total))+t(' vs me',' 相比我'):null,
          open:name?()=>enter({name:'@'+name,avatar:b.avatars?.[name],score:value,fetched:b.fetched,place,key:r.key}):null
        }));
        const controls=div(root,'tools'),search=el(controls,'input'),results=div(root);
        search.type='search';search.placeholder=t('Search cached names · ','搜索已缓存昵称 · ')+b.names.length;
        if(rank)rows.splice(rank-1,0,{name:t('You · local','我 · 试排'),value:total,open:()=>enter({name:t('Local','本机'),input:data,local:true}),mine:true,place:rank});
        if(savedRange!==r.key){savedRange=r.key;saved={};}
        let current;
        if(service?.avatar&&Object.keys(b.avatars??{}).length){
          const label=()=>portraitsUI.on()?t('Hide avatars','隐藏头像'):t('Load GitHub avatars','加载 GitHub 头像');
          const toggle=btn(controls,label(),()=>{
            portraitsUI.toggle();toggle.textContent=label();trouble.textContent='';show(current);
          });
          toggle.title=t('Visible rows only. GitHub receives your IP and public avatar IDs.','仅加载可见行。GitHub 能看到 IP 和头像编号。');
          const trouble=el(controls,'small');
          trouble.setAttribute('role','status');
          portraitsUI.failed=()=>{trouble.textContent=t('GitHub is not delivering the avatars. Try again later.','GitHub 头像暂时加载不了，请稍后再试。');};
        }
        function show(list){
          current=list;
          results.replaceChildren();
          if(list.length)standingsGrid(results,list,t,kind,saved,rows);
          else el(results,'small',t('No matches','没有匹配项'));
        }
        const filtered=()=>rows.filter(x=>x.name.toLowerCase().includes(search.value.trim().toLowerCase()));
        const nearby=()=>rows.slice(Math.max(0,rank-5),rank+4);
        search.value=saved.query??'';
        search.oninput=()=>{saved={query:search.value};show(filtered());};
        if(rank){
          btn(controls,t('Near me','我的附近'),()=>{search.value='';saved={near:true};show(nearby());});
          btn(controls,t('All ranks','全部名次'),()=>{search.value='';saved={};show(rows);});
          el(controls,'small',t('Public ranks unchanged','保留公开名次')+(rank>1?t(' · To pass next ',' · 超过前一名还差 ')+num(b.scores[rank-2]-total+1):''));
        }
        el(controls,'small',t('Tokscale sees the selected handle and IP.','查看公开资料时，Tokscale 可见所选昵称与 IP。'));
        show(saved.near&&rank?nearby():filtered());
        el(root,'p',t('Snapshot · ','快照 · ')+stamp(b.fetched));
      }
      return;
    }
    const {loading:reading,result:remote,failed}=openBoard(r.key);
    btn(bar,t('Refresh public standings','刷新公开榜单'),()=>{openBoard(r.key,true);render();}).disabled=reading;
    const entries=remote?.[kind]?.map(row=>({value:row.thousands*1000,users:row.users,name:kind==='agents'?(agents[row.name]??row.name):row.name,
      open:kind==='humans'?()=>member(row):null,note:kind==='groups'&&row.users?t('Per contributor ','人均 ')+short(row.thousands*1000/row.users):''}))??[];
    const hint=reading?t('Reading…','正在读取…'):failed?t('Board unavailable. Try later.','榜单暂不可用，请稍后再试。'):(!remote?t('Read by UTC period only. No score or ID is sent. The service sees your IP.','仅读取所选 UTC 区间，不发成绩或身份标识。服务可见 IP。'):
      entries.length?t('Self-reported · rounded to 1K. Models and agents include only volunteered breakdowns.','自愿申报，取整至千位。模型和工具只统计主动分享的明细。'):
      kind==='groups'?t('No listed circle has three scores in this period.','尚无公开圈子在本期达到 3 份成绩。'):
      remote.limited?t('Waiting for 20 entries for this exact period.','此区间不足 20 份公开成绩。'):t('No volunteered breakdowns.','尚无自愿公开的分类数据。'));
    const localK=Math.floor(total/1000);
    const trial=kind==='humans' && localK && entries.length ? 1+entries.filter(x=>x.value>localK*1000).length:null;
    hero(t('Open League','公开联赛')+'   /   '+kinds[kind],trial?'#'+trial+' / '+(entries.length+1):entries.length?entries[0].name:'—',hint,
      entries.length?[[t('Entries','条目'),entries.length],[t('Tokens','Tokens'),short(entries.reduce((s,x)=>s+x.value,0))],
        ...(trial?[[t('Trial rank','试排'),t('Local only','仅本机')]]:[])]:[]);
    standingsGrid(root,entries,t,kind);
    btn(root,t('Join or manage participation','参加或管理投稿'),()=>navigate('circles'));
  }
  onThemeChange=()=>render();
  render();
  if(data.card)by('share-card')?.click();
  return (downloads, input)=>{
    if(input){
      Object.assign(data,input);
      circles?.receive();
    }
    if(downloads.enabled===false){
      weekly.clear();
      profiles.clear();
    }
    data.downloads=downloads;data.boards=downloads.boards;
    // Avoid reopening the selected circle during a background update.
    if(!person&&tab==='circles'&&input)refreshCircle?.();
    else if(person||tab!=='circles')render();
  };
}
