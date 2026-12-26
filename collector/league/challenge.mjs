// Public, fixed installation link encoded in install-qr.png, with no referral ID.
const install = 'https://github.com/0xBigotry7/ai-usage-dashboard#quick-start';

export function seasonResult({period,rank,size,tied,local,partial=false,global=false}) {
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(period) ||
      ![rank,size,tied].every(Number.isSafeInteger) || size < 2 || size >= 1e9 ||
      rank < 1 || tied < 1 || rank+tied-1 > size || (!local && (partial || size < 20)))
    return null;
  const medal = [1,5,10].find(p => (rank+tied-1)*100 <= size*p);
  const day = period.length === 10;
  const key = 'league/seasons/v1/' + (global?'global/':local?'local/':'community/') + (day?'day':'month');
  return {period,rank,size,tied,local,partial,global,medal,day,key};
}

export function recordSeason(storage,season) {
  const {key,day,rank,size,period} = season;
  const history = {};
  try {
    const data = JSON.parse(storage.getItem(key));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [k, v] of Object.entries(data)) {
        if (/^\d{4}-\d{2}(-\d{2})?$/.test(k) && v && typeof v === 'object' &&
            Number.isSafeInteger(v.rank) && v.rank >= 1 &&
            Number.isSafeInteger(v.size) && v.size >= 2 &&
            Number.isSafeInteger(v.best) && v.best >= 1) {
          history[k] = {
            rank: v.rank,
            size: v.size,
            earned: [1, 5, 10].includes(v.earned) ? v.earned : undefined,
            previous: Number.isSafeInteger(v.previous) && v.previous >= 1 ? v.previous : undefined,
            best: v.best,
          };
        }
      }
    }
  } catch { /* Storage may be disabled. */ }
  const old = history[period];
  const earned = [1,5,10].find(p => p === season.medal || p === old?.earned);
  if (old?.rank === rank && old.size === size && old.earned === earned) return history;
  history[period] = {rank,size,earned,previous:old?.rank === rank ? old.previous : old?.rank,
    best:Math.min(rank,old?.best ?? rank)};
  for (const k of Object.keys(history).sort().slice(0,day?-90:-24)) delete history[k];
  try { storage.setItem(key,JSON.stringify(history)); } catch { /* Session preview only. */ }
  return history;
}

function seal(ctx,medal,accent) {
  const n = ({1:8,5:6,10:5})[medal] ?? 3;
  const pi = Math.PI;
  ctx.save();
  ctx.translate(600,440);
  ctx.scale(2.4,2.4);
  const ink = ctx.createLinearGradient(-100,-86,108,102);
  [accent,'#635bf3',accent,'#fff',accent,'#635bf3',accent].forEach((c,i)=>ink.addColorStop(i/6,c));
  ctx.strokeStyle = ink;
  ctx.globalAlpha = .7;
  for (let i=0;i<96;i++) {
    const f = i/96;
    ctx.beginPath();
    for (let j=0;j<=240;j++) {
      const a = j*pi/120;
      const r = 82+18*Math.cos(n*a+2*pi*f)+11*Math.cos(2*pi*f);
      const t = a+.18*Math.sin(2*pi*f);
      ctx.lineTo(r*Math.sin(t),-r*Math.cos(t));
    }
    ctx.lineWidth = i%12===0 ? .86 : .39;
    ctx.stroke();
  }
  ctx.lineWidth = .55;
  for (const r of [44,47,115,122]) {
    ctx.beginPath();
    ctx.arc(0,0,r,0,2*pi);
    ctx.stroke();
  }
  ctx.fillStyle = accent;
  for (let i=0;i<120;i++) {
    ctx.rotate(pi/60);
    ctx.fillRect(-.45,-121,.9,i%10===0?5:1.6);
  }
  ctx.restore();
}

function draw(canvas,s,qr) {
  const ctx = canvas.getContext('2d');
  const accent = ({1:'#ffda92',5:'#cfb8ff',10:'#8ad6ff'})[s.medal] ?? '#93f3de';
  const bg = ctx.createRadialGradient(580,450,50,580,450,840);
  bg.addColorStop(0,'#242e56');
  bg.addColorStop(1,'#070c19');
  ctx.fillStyle=bg;
  ctx.fillRect(0,0,1200,1500);
  function text(label,x,y,size,color='#fff',align='center',font='system-ui',weight=600,max=1050) {
    ctx.textAlign=align;
    ctx.font=weight+' '+size+'px '+font;
    ctx.fillStyle=color;
    ctx.fillText(label,x,y,max);
  }
  text('AI Usage League',75,107,46,'#fff','left');
  text(s.day?'DAILY SEASON':'MONTHLY SEASON',1125,104,30,accent,'right','monospace');
  seal(ctx,s.medal,accent);
  text(s.medal?'T O P':'LEAGUE',600,419,26,accent,'center','monospace');
  text(s.medal?s.medal+'%':'∞',600,493,68,accent);
  text(s.global?'GLOBAL BOARD  /  LOCAL ESTIMATE':s.local?'TOKSCALE  /  LOCAL ESTIMATE':'AI USAGE LEAGUE  /  COMMUNITY',600,813,34,accent,'center','monospace');
  text('#'+s.rank+' / '+s.size,600,973,140);
  text(s.period+' UTC'+(s.tied>1?'   ·   TIED':'')+(s.partial?'   ·   PARTIAL LOGS':''),600,1058,32,'#ccd7f0','center','monospace');
  if (s.global) text('THREE PUBLIC LEADERBOARDS, NOT EVERY AI USER',600,1110,24,'#9fb0d3','center','monospace');
  ctx.fillStyle=accent+'66';
  ctx.fillRect(75,1151,1050,2);
  text('Where do you rank?',75,1260,58,'#fff','left');
  text('Install AI Usage Dashboard',75,1339,38,'#fff','left','system-ui',400);
  text('npx ai-usage-hub',75,1412,35,accent,'left','monospace');
  ctx.imageSmoothingEnabled=false;
  ctx.drawImage(qr,900,1200,225,225);
}

/** Adds the season block for one result, in the words of `t` from translator(). The card stays in English. */
export function challenge(root,input,t) {
  const s = seasonResult(input);
  if (!s) return;
  const section = document.createElement('section');
  section.className='challenge';
  root.append(section);
  function add(tag,label,parent=section) {
    const el = document.createElement(tag);
    el.textContent=label;
    parent.append(el);
    return el;
  }
  let storage;
  try { storage=window.localStorage; } catch { /* Still allow card preview. */ }
  const history = recordSeason(storage,s);
  const previous = history[s.period]?.previous;
  const best = Math.min(s.rank,...Object.keys(history).filter(k=>k<=s.period).map(k=>history[k].best));
  const top=percent=>t('Top #%','前 #%').replace('#',percent);
  const change = previous ? (previous>s.rank?'↑ ':'↓ ')+Math.abs(previous-s.rank) : t('First result','首次成绩');
  const title = (s.day?t('Daily season','日赛季'):t('Monthly season','月赛季'))+' · '+(s.medal?top(s.medal):t('Challenger','挑战者'));
  add('h3',title);
  const details = add('details','');
  add('summary',change+'   ·   '+t('Best #','最佳 #')+best+'   ·   '+t('History','历史'),details);
  for (const k of Object.keys(history).sort().reverse()) {
    const entry = history[k];
    add('p',k+' UTC   ·   #'+entry.rank+' / '+entry.size+(entry.earned?'   ·   '+top(entry.earned):''),details);
  }
  add('p',t('History shows the latest place and highest badge observed. Arrows compare the previous distinct place. Saved here for up to 90 daily or 24 monthly seasons.','历史显示最近一次的名次和见到过的最高徽章。箭头与上一个不同的名次比较。在这里最多保存 90 个日赛季或 24 个月赛季。'),details);
  add('button',t('Clear this history','清除这段历史'),details).onclick=()=>{
    try { storage?.removeItem(s.key); } catch { return; }
    details.replaceChildren();
    // The block records the season each time it is built.
    add('summary',t('History cleared. This season is saved again when it is next shown.','历史已清除。本赛季下次显示时会再次保存。'),details);
  };
  const canvas = add('canvas','');
  canvas.width=1200;
  canvas.height=1500;
  canvas.hidden=true;
  canvas.setAttribute('aria-label',title+' #'+s.rank+' / '+s.size+' · '+(s.local?t('local estimate','本机估算'):t('community','社区')));
  const row = add('div','');
  row.className='row';
  const save = add('button',t('Save challenge PNG','保存挑战卡 PNG'),row);
  save.disabled=true;
  save.onclick=()=>{
    const link=document.createElement('a');
    link.download='AI-Usage-League-challenge-'+s.period+'.png';
    link.href=canvas.toDataURL();
    link.click();
  };
  const copy = add('button',t('Copy invitation','复制邀请'),row);
  copy.onclick=async()=>{
    const label = s.global?'Global board (Tokscale + Viberank + clawdboard) local estimate':s.local?'Tokscale local estimate':'AI Usage League community';
    const invitation = label+' · '+s.period+' UTC · #'+s.rank+'/'+s.size+
      (s.partial?' · Partial logs':'')+'\nTry AI Usage Dashboard\n'+install;
    try { await navigator.clipboard.writeText(invitation); copy.textContent=t('Copied','已复制'); }
    catch { add('p',invitation); copy.disabled=true; }
  };
  const qr=new Image();
  qr.onload=()=>{draw(canvas,s,qr);canvas.hidden=false;save.disabled=false;};
  qr.onerror=()=>{save.textContent=t('Card unavailable','卡片不可用');};
  qr.src='./install-qr.png';
}
