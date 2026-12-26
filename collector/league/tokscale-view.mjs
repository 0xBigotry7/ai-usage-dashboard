import { written } from './atlas/language.mjs';
import { challenge } from './challenge.mjs';
import { setupWorld, siteNames, utcTime } from './world-view.mjs';

export function standings(board, total) {
  const rank = n => 1 + board.scores.filter(score => score > n).length;
  const rows = board.names.slice(0,10).map((name,i) => {
    const score = board.scores[i];
    return {name:'@'+name, score, rank:rank(score) + Number(total > score)};
  });
  const position = total && rows.length ? rank(total) : null;
  if (position) rows.splice(position-1,0,{name:'YOU',score:total,rank:position,local:true});
  return {position,rows};
}

function tokscaleCard(board,total,partial) {
  const {position,rows} = standings(board,total);
  return {mark:'TOKSCALE', period:board.period, rows,
    place:position ? '#'+position+' / '+(board.scores.length+1) : 'TOP 10',
    line:position ? total.toLocaleString('en-US')+' TOKENS' : board.scores.length+' PUBLIC SCORES',
    note:position ? 'Local estimate · not submitted'+(partial?' · partial logs':'') : 'Public snapshot',
    foot:'tokscale.ai   /   '+utcTime(board.fetched)};
}
const hosts = {tokscale:'tokscale.ai',viberank:'viberank.app',clawdboard:'clawdboard.ai'};
/** The words of the Global board's picture, for all sites or for the one in `source`. */
export function worldCard(world,standing,total,partial,source) {
  const {position,size,rows,atBest,missing} = standing;
  const used = world.sources.filter(s => (!source || s.id === source) && s.fetched !== null);
  const first = rows.slice(0,10);
  if (position > 10 && rows[position-1]) first.push(rows[position-1]);
  const about = used.length
    ? ['One public leaderboard','Two public leaderboards','Three public leaderboards'][used.length-1]+', not every AI user'
    : 'No public leaderboard snapshot yet';
  const foot = used.length
    ? used.map(s => hosts[s.id]).join(' · ')+'   /   '+utcTime(Math.min(...used.map(s => s.fetched)))
    : 'No verified snapshot';
  return {mark:'GLOBAL BOARD'+(source ? '  /  '+siteNames[source].toUpperCase()+' ONLY' : ''), period:world.period,
    about,
    place:position ? '#'+position+' / '+size+(atBest?'+':'') : 'TOP 10',
    line:position ? (atBest?'AT BEST   ·   ':'')+total.toLocaleString('en-US')+' TOKENS' : size+' PUBLIC ENTRIES',
    rows:first.map(r => r.local ? r : {...r,name:'@'+r.name}),
    note:[position ? 'Local estimate · not submitted' : 'Public snapshot',position && partial ? 'partial logs' : '',
      missing.length ? 'incomplete, without '+missing.map(id => siteNames[id]).join(' and ') : ''].filter(Boolean).join(' · '),
    // The oldest copy says how old the picture can be.
    foot};
}

function draw(canvas,{mark,period,about,place,line,rows,note,foot}) {
  const ctx = canvas.getContext('2d');
  const mint = '#a1f6e1', white = '#f2f6ff', muted = '#acbdda';
  function label(text,x,y,size,color=white,weight=500,width=1060) {
    ctx.fillStyle=color;
    ctx.font=weight+' '+size+'px system-ui';
    ctx.fillText(text,x,y,width);
  }
  const bg=ctx.createLinearGradient(0,0,800,1500);
  bg.addColorStop(0,'#1b2546');
  bg.addColorStop(1,'#090f1c');
  ctx.fillStyle=bg;
  ctx.fillRect(0,0,1200,1500);
  for(let i=0;i<48;i++) {
    ctx.beginPath();
    ctx.ellipse(940,265,178,82,i*Math.PI/48,0,2*Math.PI);
    ctx.strokeStyle='hsla('+(209+i*1.4)+',99%,76%,.78)';
    ctx.lineWidth=2;
    ctx.stroke();
  }
  label('✳  AI Usage League',64,90,42,white,650);
  label(mark+'   /   '+period+' UTC',64,about?178:201,34,muted,500,690);
  if (about) label(about,64,220,26,muted,500,690);
  label(place,60,338,112,white,700,675);
  label(line,64,416,38,mint);
  rows.forEach(({name,rank,score,local},i)=>{
    const y=521+i*76;
    ctx.fillStyle=local?'#204048':'#ffffff12';
    ctx.fillRect(46,y-48,1108,local?69:2);
    label('#'+rank,66,y,32,local?mint:muted,500,136);
    label(name,222,y,36,local?mint:white,600,412);
    ctx.fillStyle=local?mint:'#879efa';
    ctx.fillRect(660,y-17,160*score/Math.max(rows[0].score,1),8);
    ctx.textAlign='right';
    label(score.toLocaleString('en-US'),1132,y,33,local?mint:white,500,294);
    ctx.textAlign='left';
  });
  label(note,64,1384,33,mint);
  label(foot,64,1446,32,muted);
  canvas.setAttribute('aria-label',rows.map(r=>'#'+r.rank+' '+r.name+' '+r.score).join(', '));
}

/**
 * The Global board's tab: the combined board for this month once its question has a
 * yes, and the Tokscale comparison for today, last month and without that yes.
 * `words` returns the page's present `t` from translator(), `toMonth` turns the page
 * to this month. The pictures themselves stay in English.
 */
export function setupTokscale(words,toMonth) {
  const el = id=>document.getElementById(id);
  const toggle=el('publicSwitch'),others=el('worldSwitch'),refresh=el('publicRefresh'),canvas=el('publicCard');
  let state,report,sample,active,timer,pending=false,error=false;
  let lastResult,shown,queue=Promise.resolve();
  const world=setupWorld((action,body)=>request([action,body]),()=>render());
  const joined=()=>state?.world.decision==='on';
  function status(t,entries,missing) {
    const enabled=!!state?.enabled;
    if(error) return t('Collector unavailable. Check settings again.','采集器不可用。请再次检查设置。');
    if(!state) return '';
    if(state.undecided) return t('Download the public standings of tokscale.ai, viberank.app and clawdboard.ai once a day to see where you stand? Nothing of yours is sent. Each site sees your IP address.','要每天从 tokscale.ai、viberank.app 和 clawdboard.ai 各下载一次公开榜单，看看自己排在哪里吗？不会发送你的任何数据，各网站能看到你的 IP 地址。');
    if(!enabled) return t('Downloads paused. Resume in Download settings.','下载已暂停。可在“下载设置”里恢复。');
    if(state.world.decision==='undecided') return t('New: add viberank.app and clawdboard.ai to Tokscale for one Global board of this month? They are asked once a day. Nothing of yours is sent. Both sites see your IP address.','新增：把 viberank.app 和 clawdboard.ai 与 Tokscale 合成本月的国际总榜吗？每天各请求一次，不会发送你的任何数据，这两个网站能看到你的 IP 地址。');
    if(state.busy) return t('Downloading public scores…','正在下载公开成绩…');
    if(missing.length) return t('This board is incomplete. Missing: #.','榜单不完整，缺少：#。').replace('#',missing.map(id=>siteNames[id]).join(', '));
    if(!joined() && state.failed) return t('Incomplete refresh. Saved snapshots retained.','刷新不完整。已保存的快照仍然保留。');
    if(!entries) return t('No verified scores for this period.','这个周期没有经过校验的成绩。');
    if(sample || !report.total) return t('Public scores only. Read local logs to compare.','只有公开成绩。读取本机日志后才能对比。');
    return '';
  }
  function render() {
    const t=words();
    const enabled=!!state?.enabled, decision=state?.world.decision;
    const combined=enabled && joined() && report.period===state.world.period;
    const board=state?.boards.find(b=>b.period===report.period && b.scores.length);
    const total=!sample && el('insertMe').checked ? report.total : 0;
    const standing=combined && state.world.entries.length ? world.show(state.world,total,t) : null;
    const entries=combined ? standing?.size : board?.scores.length;
    toggle.disabled=others.disabled=pending || !state;
    toggle.textContent=!state?t('Checking settings…','正在检查设置…'):enabled?t('Pause downloads and clear cache','暂停下载并清除缓存'):t('Resume daily downloads','恢复每日下载');
    toggle.setAttribute('aria-pressed',String(enabled));
    toggle.hidden=!!state?.undecided;
    others.hidden=!enabled || !decision || decision==='undecided';
    others.textContent=joined()?t('Remove Viberank and clawdboard','移除 Viberank 和 clawdboard'):t('Add Viberank and clawdboard','加入 Viberank 和 clawdboard');
    refresh.hidden=!enabled;
    refresh.disabled=pending || state?.busy || Date.now()-state?.last<120000;
    const asking=!error && !!state && (state.undecided || (enabled && decision==='undecided'));
    el('worldAsk').hidden=!asking;
    el('worldYes').disabled=el('worldNo').disabled=pending;
    el('worldYes').textContent=enabled?t('Add both','加入这两个'):t('Download daily','每天下载');
    el('worldNo').textContent=t('Not now','暂不');
    el('publicStatus').textContent=written(status(t,entries,combined && standing ? standing.missing : []));
    el('monthOnly').hidden=!enabled || !joined() || combined;
    el('worldOff').hidden=!enabled || decision!=='off';
    el('worldBoard').hidden=el('worldMore').hidden=!standing;
    el('publicBoard').hidden=!enabled || !(combined ? standing : board);
    el('includeLocal').hidden=sample || !report.total;
    let result=null;
    if(!el('publicBoard').hidden && total) {
      if(!combined) result={period:board.period,rank:standings(board,total).position,size:board.scores.length+1,
        tied:1+board.scores.filter(score=>score===total).length,local:true,partial:report.partial};
      // A season is a place on the whole board, which one site or a cut-off one is not.
      else if(!world.source && !standing.missing.length && !standing.atBest)
        result={period:state.world.period,rank:standing.position,size:standing.size,tied:standing.tied,local:true,partial:report.partial,global:true};
    }
    const id = JSON.stringify([result,document.documentElement.lang]);
    if (id !== lastResult) {
      lastResult=id;
      const root = el('localChallenge');
      root.replaceChildren();
      if (result) challenge(root,result,t);
    }
    // The Tokscale board is its picture. The combined one has rows on the page, so its picture waits folded.
    if(shown!==combined) { shown=combined; el('publicPicture').open=!combined; }
    if(standing && standing.rows.length) draw(canvas,worldCard(state.world,standing,total,report.partial,world.source));
    else if(enabled && board) draw(canvas,tokscaleCard(board,total,report.partial));
    else canvas.getContext('2d').clearRect(0,0,1200,1500);
  }
  /** Sends one command after the other, each a name with the body it needs, and stops at the first that fails. */
  async function run(actions) {
    clearTimeout(timer);
    pending=true;
    for(const id of ['publicSwitch','worldSwitch','publicRefresh','worldYes','worldNo']) el(id).disabled=true;
    try {
      for(const [action,body] of actions) {
        const response=await fetch('./tokscale/'+action,{method:'POST',credentials:'omit',cache:'no-store',redirect:'error',
          headers:{'X-League-Local':'scan',...(body?{'Content-Type':'application/json'}:{})},body:body && JSON.stringify(body),
          signal:AbortSignal.timeout(8000)});
        if(!response.ok) throw Error();
        state=await response.json();
      }
      error=false;
    } catch { error=true; }
    pending=false;
    render();
    if(active) timer=setTimeout(()=>request(['status']),state?.busy?2000:15000);
  }
  // A click during a request waits for its answer. It is not lost.
  function request(...actions) { queue=queue.then(()=>run(actions)); }
  toggle.onclick=()=>request([state.enabled?'off':'on']);
  others.onclick=()=>request([joined()?'world-off':'world-on']);
  // Each site is asked only after the yes to the question that names it.
  el('worldYes').onclick=()=>request(...(state.enabled?[]:[['on']]),['world-on']);
  el('worldNo').onclick=()=>request([state.enabled?'world-off':'off']);
  el('worldMonth').onclick=toMonth;
  refresh.onclick=()=>request(['refresh']);
  el('insertMe').onchange=render;
  el('publicSave').onclick=()=>{
    const link=document.createElement('a');
    link.download='AI-Usage-League-'+(shown?'global':'tokscale')+(shown && world.source?'-'+world.source:'')+'-'+report.period+'.png';
    link.href=canvas.toDataURL();
    link.click();
  };
  return {
    update(r,demo) {report=r;sample=demo;render();},
    activate(value) {active=value;clearTimeout(timer);if(active) request(['status']);},
  };
}
