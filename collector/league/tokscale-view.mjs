import { challenge } from './challenge.mjs';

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

function draw(canvas,board,total,partial) {
  const {position,rows} = standings(board,total);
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
  label('TOKSCALE   /   '+board.period+' UTC',64,201,34,muted);
  label(position ? '#'+position+' / '+(board.scores.length+1) : 'TOP 10',60,338,112,white,700,675);
  label(position ? total.toLocaleString('en-US')+' TOKENS' : board.scores.length+' PUBLIC SCORES',64,416,38,mint);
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
  label(position?'Local estimate · not submitted'+(partial?' · partial logs':''):'Public snapshot',64,1384,33,mint);
  label('tokscale.ai   /   '+new Date(board.fetched).toISOString().slice(0,16).replace('T',' ')+' UTC',64,1446,32,muted);
  canvas.setAttribute('aria-label',rows.map(r=>'#'+r.rank+' '+r.name+' '+r.score).join(', '));
}

/** `words` returns the page's present `t` from translator(). The card itself stays in English. */
export function setupTokscale(words) {
  const el = id=>document.getElementById(id);
  const toggle=el('publicSwitch'),refresh=el('publicRefresh'),canvas=el('publicCard');
  let state,report,sample,active,timer,pending=false,error=false;
  let lastResult;
  function render() {
    const t=words();
    const board=state?.boards.find(b=>b.period===report.period && b.scores.length);
    const enabled=!!state?.enabled;
    toggle.disabled=pending || !state;
    toggle.textContent=!state?t('Checking settings…','正在检查设置…'):enabled?t('Pause downloads and clear cache','暂停下载并清除缓存'):state.undecided?t('Download daily','每天下载'):t('Resume daily downloads','恢复每日下载');
    toggle.setAttribute('aria-pressed',String(enabled));
    refresh.hidden=!enabled;
    refresh.disabled=pending || state?.busy || Date.now()-state?.last<120000;
    el('publicStatus').textContent=error?t('Collector unavailable. Check settings again.','采集器不可用。请再次检查设置。'):
      state?.undecided?t('Download the public standings from tokscale.ai once a day to compare with them here? Nothing of yours is sent. Tokscale sees your IP address.','要每天从 tokscale.ai 下载一次公开榜单，在本机对比吗？不会发送你的任何数据，Tokscale 能看到你的 IP 地址。'):
      state && !enabled?t('Downloads paused. Resume in Download settings.','下载已暂停。可在“下载设置”里恢复。'):
      state?.busy?t('Downloading public scores…','正在下载公开成绩…'):state?.failed?t('Incomplete refresh. Saved snapshots retained.','刷新不完整。已保存的快照仍然保留。'):
      enabled && !board?t('No verified scores for this period.','这个周期没有经过校验的成绩。'):
      enabled && (sample || !report.total)?t('Public scores only. Read local logs to compare.','只有公开成绩。读取本机日志后才能对比。'):'';
    el('publicBoard').hidden=!enabled || !board;
    el('includeLocal').hidden=sample || !report.total;
    const total = enabled && board && !sample && el('insertMe').checked ? report.total : 0;
    const result = total ? {period:board.period,rank:standings(board,total).position,size:board.scores.length+1,
      tied:1+board.scores.filter(score=>score===total).length,local:true,partial:report.partial} : null;
    const id = JSON.stringify([result,document.documentElement.lang]);
    if (id !== lastResult) {
      lastResult=id;
      const root = el('localChallenge');
      root.replaceChildren();
      if (result) challenge(root,result,t);
    }
    if(enabled && board) draw(canvas,board,total,report.partial);
    else canvas.getContext('2d').clearRect(0,0,1200,1500);
  }
  async function request(action) {
    if(pending) return;
    clearTimeout(timer);
    pending=true;
    toggle.disabled=refresh.disabled=true;
    try {
      const response=await fetch('./tokscale/'+action,{method:'POST',credentials:'omit',cache:'no-store',
        redirect:'error',headers:{'X-League-Local':'scan'},signal:AbortSignal.timeout(8000)});
      if(!response.ok) throw Error();
      state=await response.json();
      error=false;
    } catch { error=true; }
    pending=false;
    render();
    if(active) timer=setTimeout(()=>request('status'),state?.busy?2000:15000);
  }
  toggle.onclick=()=>request(state.enabled?'off':'on');
  refresh.onclick=()=>request('refresh');
  el('insertMe').onchange=render;
  el('publicSave').onclick=()=>{
    const link=document.createElement('a');
    link.download='AI-Usage-League-tokscale-'+report.period+'.png';
    link.href=canvas.toDataURL();
    link.click();
  };
  return {
    update(r,demo) {report=r;sample=demo;render();},
    activate(value) {active=value;clearTimeout(timer);if(active) request('status');},
  };
}
