const day = ms=>new Date(ms).toISOString().slice(0,10);
const unit=86400000;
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
    if(!data.utc) add(days,row.date,row.total);
  }
  if(data.utc) for(const [d,n] of Object.entries(data.utc)) if(within(d)) add(days,d,n);
  const ordered=[...days].sort(([a],[b])=>a.localeCompare(b));
  const total=ordered.reduce((sum,[,n])=>sum+n,0);
  const list=map=>[...map].map(([name,value])=>({name,value})).sort((a,b)=>b.value-a.value);
  return {models:list(models),agents:list(agents),days:ordered,total};
}

const by=id=>document.getElementById(id);
const num=n=>n.toLocaleString('en-US');
const short=n=>new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:2}).format(n);
const money=(n,c='USD')=>Number.isFinite(n)?(c==='USD'?'$':(c??'')+' ')+short(n):'—';
function el(parent,tag,text,cls) {
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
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
  by('subject').textContent=title;body.replaceChildren();
  if(!dlg.open)dlg.showModal();
  dlg.scrollTop=0;
  return body;
}
function ribbon(canvas,seed) {
  const c=canvas.getContext('2d');
  canvas.width=960;canvas.height=540;
  c.translate(475,264);c.rotate(-0.34);c.scale(1.25,.96);
  const gradient=c.createLinearGradient(-268,-190,258,225);
  ['#88f3de','#95acff','#675eea','#ccb9ff','#90e4ff'].forEach((color,i)=>gradient.addColorStop(i/4,color));
  c.strokeStyle=gradient;
  for(let i=0;i<88;i++){
    const f=i/87;
    c.beginPath();
    for(let j=0;j<=240;j++){
      const a=j*Math.PI/120;
      const r=172+55*Math.sin(a*seed+f*3)+27*Math.cos(a*2-f*6);
      c.lineTo(r*Math.cos(a+.65*f),r*Math.sin(a+.65*f)*.85+52*Math.sin(2*a+4*f));
    }
    c.globalAlpha=.34+.45*Math.pow(Math.cos(6*f),2);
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
  const c=canvas.getContext('2d');
  const peak=days.reduce((a,b)=>a[1]>=b[1]?a:b);
  const first=Date.parse(days[0][0]);
  const span=1+(Date.parse(days.at(-1)[0])-first)/unit;
  const step=1440/span;
  const color=c.createLinearGradient(0,0,0,245);
  color.addColorStop(0,'#a9f7e0');color.addColorStop(1,'#556cd4');
  c.fillStyle=color;
  const map=new Map(days);
  for(const [d,n] of days){
    const h=Math.max(2,n/Math.max(1,peak[1])*235);
    const w=Math.min(90,Math.max(1,step*.76));
    c.fillRect(((Date.parse(d)-first)/unit+.5)*step-w/2,244-h,w,h);
  }
  const reset=()=>label.textContent=t('Peak ','峰值 ')+peak[0]+'   ·   '+num(peak[1]);
  reset();
  canvas.onpointermove=e=>{
    const d=day(first+Math.min(span-1,Math.max(0,Math.floor(e.offsetX/canvas.clientWidth*span)))*unit);
    label.textContent=d+'   ·   '+(map.has(d)?num(map.get(d)):t('No record','无记录'));
  };
  canvas.onpointerleave=reset;
  const axis=div(g,'line');el(axis,'small',days[0][0]);el(axis,'small',days.at(-1)[0]);
}
function hero(label,value,note,stats=[],seed=4) {
  const h=by('hero');h.replaceChildren();
  ribbon(el(h,'canvas'),seed);el(h,'div',label,'eyebrow');
  el(h,'h1',value);el(h,'p',note);
  const strip=div(h,'strip');
  for(const [k,v] of stats){const cell=div(strip,'metric');el(cell,'small',k);el(cell,'b',v);}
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
      el(line,'em','#'+(r.place??place));
      const title=div(line);el(title,'b',r.name);
      if(r.note)el(title,'div',r.note,'note');
      const meter=el(line,'meter');meter.max=max;meter.value=r.value;
      el(line,'strong',short(r.value)).title=num(r.value);
    });
    if(limit<entries.length)btn(list,t('Show more','查看更多'),()=>{limit+=35;more();});
  }
  more();
}
const agents={codex:'Codex',claude:'Claude Code',kimi:'Kimi Code',antigravity:'Antigravity'};
function linkText(p,url){
  if(typeof url==='string' && url.startsWith('https://'))el(p,'p',url,'source');
}
function library(root,db,t,capital) {
  const tabs=capital?['events','orgs','metrics','capex']:['models','benchmarks'];
  const labels=capital?[t('Deals','事件'),t('Organizations','机构'),t('Financials','财务指标'),t('CapEx','资本支出')]:
    [t('Model catalog','模型库'),t('Benchmarks','基准测试')];
  hero(capital?'Capital  /  Tokscale':'Models  /  models.dev',capital?db.events.length+' '+t('events','项事件'):db.models.length+' '+t('models','个模型'),
    capital?t('Funding, deals and filings. Figures have different bases.','融资、交易与披露。各金额的统计口径不同。'):
      t('List prices in USD per million tokens. Check the snapshot date.','每百万 Token 的美元标价，注意快照日期。'),
    capital?[[t('Organizations','机构'),db.orgs.length],[t('CapEx series','资本支出序列'),db.capex.series.length],[t('Latest event','最近事件'),db.events[0].date]]:
      [[t('Benchmarks','基准'),db.benchmarks.length],[t('Price snapshot','价格快照'),db.pricesAt.slice(0,10)]],capital?6:5);
  const tools=div(root,'tools'),filter=div(root,'tools'),grid=div(root,'grid');
  const input=el(filter,'input');input.type='search';input.placeholder=t('Search names or keywords','搜索名称或关键词');
  const options=div(filter,'tools');
  const org=id=>db.orgs.find(x=>x.id===id)?.name??id;
  const source=(p,id)=>{
    const s=db.sources[id];if(s){el(p,'b',s.publisher+' · '+s.date);linkText(p,s.url);}
  };
  let tab,items,limit,compare=[];
  const compareBar=div(root,'tools');
  root.insertBefore(compareBar,grid);
  function prices(p,m){
    el(p,'p',t('Provider · Input / Output / Cache read / Cache write','服务商 · 输入 / 输出 / 缓存读取 / 缓存写入'));
    for(const o of m.offerings){
      const line=div(p,'line');
      el(line,'b',o.provider);
      el(line,'span',[o.input,o.output,o.cacheRead,o.cacheWrite].map(n=>n==null?'—':'$'+n).join(' / '));
    }
  }
  function scores(p,m){
    for(const b of db.benchmarks){
      const hits=b.results.filter(r=>r.modelKey===m.modelKey);
      if(hits.length)el(p,'p',b.name+' · '+b.date+' · '+hits.map(x=>[x.score,x.effort,x.agent].filter(v=>v!=null).join(' ')).join(' / '));
    }
  }
  function compareTools(){
    compareBar.replaceChildren();
    for(const m of compare)btn(compareBar,m.name+' ×',()=>{compare=compare.filter(x=>x!==m);compareTools();});
    if(compare.length>1)btn(compareBar,t('Compare','对比'),()=>{
      const p=modal(t('Model comparison','模型对比'));
      for(const m of compare){el(p,'h2',m.name);el(p,'p',t('Context','上下文')+' '+(m.context??'—')+' · '+t('Output','输出')+' '+(m.maxOutput??'—'));scores(p,m);prices(p,m);}
    },'primary');
  }
  function model(m){
    const p=modal(m.name);
    el(p,'p',m.modelKey+' · '+(m.releaseDate??'—'));
    el(p,'h3',t('Context','上下文')+' '+(m.context??'—')+' · '+t('Output','输出')+' '+(m.maxOutput??'—'));
    btn(p,t('Add to comparison (up to 3)','加入对比（最多 3 个）'),()=>{
      if(!compare.includes(m) && compare.length<3)compare.push(m);
      compareTools();document.querySelector('dialog').close();
    }).disabled=compare.length>=3 || compare.includes(m);
    prices(p,m);scores(p,m);
  }
  function event(e){
    const p=modal(e.title);el(p,'small',e.date+' · '+e.kind+' · '+e.status);
    el(p,'p',e.summary);
    for(const a of e.amounts)el(p,'p',[a.label,a.basis,money(a.value,a.currency),a.status].filter(Boolean).join(' · '));
    for(const id of e.sources)source(p,id);
  }
  function draw(){
    grid.replaceChildren();
    const needle=input.value.trim().toLowerCase();
    const hits=items.filter(x=>x.slice(0,3).join(' ').toLowerCase().includes(needle));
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
    if(tab==='models'){
      const update=order=>{
        const rows=[...db.models];
        if(order==='context')rows.sort((a,b)=>b.context-a.context);
        else rows.sort((a,b)=>(b.releaseDate??'').localeCompare(a.releaseDate??''));
        items=rows.map(m=>[m.name,m.releaseDate??m.modelKey,
          (m.context?short(m.context):'—')+' '+t('context','上下文')+' · '+m.offerings.length+' '+t('offers','种报价')+' · '+(m.offerings[0]?.provider??''),()=>model(m)]);
        draw();
      };
      select(options,[['new',t('Newest','最新')],['context',t('Context size','上下文长度')]],'new',update);update('new');
    }else if(tab==='benchmarks'){
      const update=key=>{
        const b=db.benchmarks.find(x=>x.id===key);
        items=b.results.map(r=>[r.name,b.source+' · '+b.date,[r.score,r.effort,r.agent].filter(x=>x!=null).join(' · '),()=>{
          const p=modal(b.name);el(p,'b',r.name+' · '+r.score);el(p,'p',[r.modelKey,r.mapping,b.date].filter(Boolean).join(' / '));b.urls.forEach(u=>linkText(p,u));
        }]);draw();
      };
      select(options,db.benchmarks.map(b=>[b.id,b.name]),db.benchmarks[0].id,update);update(db.benchmarks[0].id);
    }else if(tab==='events'){
      const update=key=>{
        items=db.events.filter(e=>key==='all'||e.kind===key).map(e=>[e.title,e.kind+' · '+e.date,
          e.parties.map(org).join(' / ')+' · '+e.status,()=>event(e)]);draw();
      };
      select(options,[['all',t('All types','全部类型')],...[...new Set(db.events.map(e=>e.kind))].map(x=>[x,x])],'all',update);update('all');
    }else if(tab==='orgs'){
      items=db.orgs.map(o=>[o.name,o.status??'—',(o.categories??[]).join(' · '),()=>{
        const p=modal(o.name);const rows=db.events.filter(e=>e.parties.includes(o.id));
        el(p,'small',rows.length+' '+t('related events','项相关事件'));
        rows.forEach(e=>btn(p,e.date+' · '+e.title,()=>event(e)));
      }]);
    }else if(tab==='metrics'){
      items=db.metrics.map(m=>[org(m.org),m.asOf,m.label+' · '+money(m.value,m.currency),()=>{
        const p=modal(org(m.org));el(p,'b',m.label);el(p,'p',[m.asOf,m.status,m.basis,money(m.value,m.currency)].join(' · '));source(p,m.sourceId);
      }]);
    }else{
      items=db.capex.series.map(s=>[org(s.org),'SEC · '+s.cik,s.lineItem,()=>{
        const p=modal(org(s.org));el(p,'p',db.capex.definition);
        for(const f of [...s.facts].sort((a,b)=>b.end.localeCompare(a.end)))el(p,'p',f.start+' → '+f.end+' · '+money(f.value,s.currency)+' · '+f.form+' · '+f.accession);
      }]);
    }
    draw();
  }
  tabs.forEach((id,i)=>btn(tools,labels[i],()=>change(id)));
  input.oninput=()=>{limit=24;draw();};
  change(tabs[0]);
}

export function mount(data,db,service) {
  const scope=by('scope'),root=by('view'),nav=by('nav');
  let zh=data.zh??navigator.language.startsWith('zh');
  const t=(a,b)=>zh?b:a;
  const today=day(Date.now());
  let preset='month',start=today.slice(0,7)+'-01',end=today,tab='tracker',board='local';
  let kind='humans',remote,revision=0,loading=false,message='';
  const close=()=>document.querySelector('dialog').close();
  by('dismiss').onclick=close;
  by('lang').onclick=()=>{zh=!zh;render();};
  by('credits').onclick=()=>el(modal(t('Sources and notices','来源与许可')),'pre',db.credits);
  function render(){
    const version=++revision;
    document.documentElement.lang=zh?'zh-CN':'en';
    by('lang').textContent=zh?'English':'中文';
    by('mode').textContent=data.readOnly?t('Read only · no submissions','只读对比 · 无投稿'):t('No automatic submissions','不自动投稿');
    by('credits').textContent=t('Sources & licenses','数据来源与许可')+' · '+db.rev.slice(0,8);
    nav.replaceChildren();scope.replaceChildren();root.replaceChildren();by('hero').replaceChildren();
    const tabs=[['tracker',t('Tracker','趋势')],['boards',t('Leaderboards','排行榜')],['library',t('Models','模型库')],['capital',t('Capital','产业资本')],['circles',t('Circles','我的圈子')]];
    for(const [id,name] of tabs)btn(nav,name,()=>{tab=id;render();}).setAttribute('aria-pressed',tab===id);
    if(tab==='library'||tab==='capital')return library(root,db,t,tab==='capital');
    const presets=[['today',t('Today','今天')],['yesterday',t('Yesterday','昨天')],['week',t('This week','本周')],['lastWeek',t('Last week','上周')],
      ['seven',t('Last 7 days','近 7 天')],['thirty',t('Last 30 days','近 30 天')],['month',t('This month','本月')],
      ['previous',t('Last month','上月')],['year',t('This year','今年')],['all',t('All time','全部历史')],['custom',t('Custom','自定义')]];
    const change=()=>{remote=null;loading=false;message='';render();};
    select(scope,presets,preset,id=>{preset=id;change();}).setAttribute('aria-label',t('Period','周期'));
    if(preset==='custom')for(const side of ['from','to']){
      const input=el(scope,'input');input.type='date';input.max=today;input.min='1970-01-01';input.value=side==='from'?start:end;
      input.setAttribute('aria-label',side);input.onchange=()=>{if(side==='from')start=input.value;else end=input.value;change();};
    }
    const r=rangeFor(preset,Date.parse(today),start,end);
    if(!r){el(root,'p',t('Choose a valid date range ending today or earlier.','请检查起止日期，结束日期不能晚于今天。'));return;}
    const stats=countRows(data,r);
    const {total,days}=stats;
    const coverage=days.length?days[0][0]+' → '+days.at(-1)[0]:t('No records','暂无记录');
    el(scope,'small',(preset==='all'?t('All observed dates','全部已读日期'):r.start+' → '+r.end)+' UTC');
    const note=(data.partial?t('Partial logs · ','部分记录 · '):'')+t('Observed dates ','实际记录 ')+coverage;
    const api={root,btn,el,div,select,modal,close,t,hero,table,short,num,r,stats,partial:data.partial,render,valid:()=>version===revision};
    if(tab==='circles'){
      if(service?.manage && !data.readOnly)return service.manage(api);
      hero('Circles  /  Read only',t('Private mode','私人只读模式'),t('No membership or submission key on this client.','此客户端不创建成员身份，不提交用量。'));
      el(root,'p',t('View listed circle totals under Leaderboards → Groups. Private leaderboards require membership.','在「排行榜 → 圈子」查看自愿公开的圈子总榜。私密榜只向成员开放。'));return;
    }
    const splitNote=data.utc?t('Model and agent entries follow the local reporting calendar. Totals and ranking use UTC.','模型与工具明细按本地报表日历。总量、趋势与排名按 UTC。'):'';
    const rowsFor=k=>stats[k].map(x=>({...x,name:k==='agents'?(agents[x.name]??x.name):x.name}));
    if(tab==='tracker'){
      hero(t('Local tracker   /   tokens incl. cache','本机统计   /   含缓存 Token'),total?num(total):'—',note,[
        [t('Active days','活跃天数'),days.length],[t('Daily average¹','活跃日均值'),days.length?short(Math.round(total/days.length)):'—'],
        [t('Models','模型'),stats.models.length],[t('Agents','工具'),stats.agents.length]],4);
      if(!total)el(root,'p',t('Read selected logs in League or choose a different period. Missing dates are not zeros.','请在 League 读取所选记录或更换日期。没有记录的日期不会计作零。'));
      chart(root,days,t);
      el(root,'p',t('¹ Active days only. All time includes only available logs.','仅按活跃日计算均值。全部历史只包含已读取的日志。')+splitNote);
      const grid=div(root,'grid');
      for(const k of ['models','agents']){
        const panel=div(grid,'block');
        el(panel,'h2',k==='models'?t('Models','模型'):t('Agents','工具'));
        table(panel,rowsFor(k),t);
      }
      return;
    }
    const bar=div(root,'tools');
    for(const [k,title] of [['humans',t('Humans','用户')],['models',t('Models','模型')],['agents',t('Agents','工具')],['groups',t('Groups','圈子')]]){
      btn(bar,title,()=>{kind=k;if(k==='groups')board='open';render();}).setAttribute('aria-pressed',kind===k);
    }
    const choices=[['open',t('Open League · voluntary','公开联赛 · 自愿参加')]];
    if(kind!=='groups')choices.unshift(['local',kind==='humans'?t('Tokscale · cached','Tokscale · 已缓存'):t('My usage','我的用量')]);
    select(bar,choices,board,v=>{board=v;render();});
    if(board==='local' && kind!=='humans'){
      const rows=rowsFor(kind);
      hero(t('Personal · tokens','本机 · Token'),rows.length?rows[0].name:'—',splitNote||note,[[t('Observed','已记录'),short(rows.reduce((s,x)=>s+x.value,0))]]);
      table(root,rows,t);return;
    }
    if(board==='local'){
      const b=data.boards?.find(b=>b.period===r.key);
      const size=b?.scores.length;
      const rank=total && size ? 1+b.scores.filter(v=>v>total).length:null;
      hero('Tokscale  /  '+t('local estimate','本地试排'),rank?'#'+rank+' / '+(size+1):'—',
        size?note:t('No verified snapshot for this range. Select Open League or use a cached day or month.','该区间没有完整快照。可选公开联赛或已缓存的日榜、月榜。'),
        [[t('Local tokens','本机用量'),total?short(total):'—'],[t('Public accounts','公开账号'),size??'—']]);
      if(size){
        const rows=b.names.map((name,i)=>({name:'@'+name,value:b.scores[i],place:1+b.scores.filter(x=>x>b.scores[i]).length+Number(total>b.scores[i])}));
        if(rank)rows.splice(rank-1,0,{name:t('You · local','我 · 试排'),value:total,mine:true,place:rank});
        table(root,rows,t);
        el(root,'p',t('Snapshot · ','快照 · ')+new Date(b.fetched).toISOString().slice(0,16).replace('T',' ')+' UTC');
      }
      return;
    }
    btn(bar,t('Read public standings','读取公开榜'),async()=>{
      if(loading)return;
      loading=true;message='';render();
      const key=r.key;
      try {
        const result=await service.read(key);
        if(key===rangeFor(preset,Date.parse(today),start,end)?.key)remote=result;
      }catch{message=t('Board unavailable. Try later.','榜单暂不可用，请稍后再试。');}
      finally{loading=false;render();}
    }).disabled=loading;
    const entries=remote?.[kind]?.map(row=>({value:row.thousands*1000,name:kind==='agents'?(agents[row.name]??row.name):row.name,
      note:row.users?row.users+' '+t('contributors','人参与'):''}))??[];
    const hint=loading?t('Reading…','正在读取…'):message||(!remote?t('Read by UTC period only. No score or ID is sent. The service sees your IP.','仅读取所选 UTC 区间，不发成绩或身份标识。服务可见 IP。'):
      entries.length?t('Self-reported · rounded to 1K. Models and agents include only volunteered breakdowns.','自愿申报，取整至千位。模型和工具只统计主动分享的明细。'):
      kind==='groups'?t('No listed circle has three scores in this period.','尚无公开圈子在本期达到 3 份成绩。'):
      remote.limited?t('Waiting for 20 entries for this exact period.','此区间不足 20 份公开成绩。'):t('No volunteered breakdowns.','尚无自愿公开的分类数据。'));
    const localK=Math.floor(total/1000);
    const trial=kind==='humans' && localK && entries.length ? 1+entries.filter(x=>x.value>localK*1000).length:null;
    hero('Open League   /   '+kind,trial?'#'+trial+' / '+(entries.length+1):entries.length?entries[0].name:'—',hint,
      trial?[[t('Hypothetical extra entry','假设新增一人'),t('Local only','本地试排')]]:[]);
    table(root,entries,t);
    if(!data.readOnly)btn(root,t('Join or manage participation','参加或管理投稿'),()=>{tab='circles';render();});
  }
  render();
}
