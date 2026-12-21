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
      const title=div(line);if(r.open)btn(title,r.name+'  ›',r.open,'person');else el(title,'b',r.name);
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
function library(root,db,t) {
  const tabs=['models','benchmarks'];
  const labels=[t('Model catalog','模型库'),t('Benchmarks','基准测试')];
  hero('Models  /  models.dev',db.models.length+' '+t('models','个模型'),
      t('List prices in USD per million tokens. Check the snapshot date.','每百万 Token 的美元标价，注意快照日期。'),
      [[t('Benchmarks','基准'),db.benchmarks.length],[t('Price snapshot','价格快照'),db.pricesAt.slice(0,10)]],5);
  const tools=div(root,'tools'),filter=div(root,'tools'),grid=div(root,'grid');
  const input=el(filter,'input');input.type='search';input.placeholder=t('Search names or keywords','搜索名称或关键词');
  const options=div(filter,'tools');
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
    }
    draw();
  }
  tabs.forEach((id,i)=>btn(tools,labels[i],()=>change(id)));
  input.oninput=()=>{limit=24;draw();};
  change(tabs[0]);
}

// The contribution total is authoritative. Never add client or model splits to it.
export function publicDays(input) {
  const rows=[],utc={},seen=new Set();
  for(const d of input.contributions){
    if(!/^\d{4}-\d\d-\d\d$/.test(d.date) || day(Date.parse(d.date))!==d.date || seen.has(d.date))throw Error();
    seen.add(d.date);
    const total=d.totals.tokens;
    if(!Number.isSafeInteger(total)||total<0)throw Error();
    if(!total)continue;
    utc[d.date]=total;
    for(const c of d.clients??[])for(const [model,m] of Object.entries(c.models??{})){
      if(Number.isSafeInteger(m.tokens)&&m.tokens>0)rows.push({date:d.date,model,source:String(c.client),total:m.tokens});
    }
  }
  return {rows,utc,mix:input.contributions.map(d=>({date:d.date,total:d.totals.tokens,
    cache:d.tokenBreakdown?.cacheRead,output:d.tokenBreakdown?.output,write:d.tokenBreakdown?.cacheWrite}))};
}
function breakdown(rows,r){
  const a=rows.filter(x=>x.date>=r.start&&x.date<=r.end&&x.total>0);
  const sum=k=>a.reduce((n,x)=>n+x[k],0);
  if(!a.length||a.some(x=>['cache','output','write'].some(k=>!Number.isSafeInteger(x[k])||x[k]<0)||x.cache+x.output+x.write>x.total))return;
  const total=sum('total'),read=sum('cache'),output=sum('output'),write=sum('write');
  return [total-read-write-output,output,read,write];
}
function calendar(root,days,t,open){
  if(!days.length)return;
  const box=div(root,'block'),line=div(box,'line');
  el(line,'h3',t('Contributions','活跃日历'));
  const hover=el(line,'small');
  const map=new Map(days),peak=Math.max(...map.values());
  const last=Date.parse(days.at(-1)[0]),first=Math.max(Date.parse(days[0][0]),last-363*unit);
  const grid=div(box,'calendar');
  const compact=last-first<31*unit;
  if(compact)grid.classList.add('compact');
  const pad=compact?0:(new Date(first).getUTCDay()+6)%7;
  for(let i=0;i<pad;i++)div(grid,'');
  for(let ms=first;ms<=last;ms+=unit){
    const d=day(ms),n=map.get(d);
    const b=btn(grid,'',()=>open(d),'cell');
    if(compact)b.textContent=d.slice(-2);
    b.disabled=!n;
    b.dataset.level=n?Math.ceil(5*Math.sqrt(n/peak)):0;
    b.title=d+' · '+(n?num(n):t('No record','无记录'));
    b.setAttribute('aria-label',b.title);
    b.onfocus=b.onpointerenter=()=>hover.textContent=b.title;
    if(ms===last)hover.textContent=b.title;
  }
  const foot=div(box,'line');
  el(foot,'small',day(first)+' — '+day(last));
  const legend=div(foot,'tools');el(legend,'small',t('Less','少'));
  for(let i=1;i<=5;i++)div(legend,'cell').dataset.level=i;
  el(legend,'small',t('More','多'));
  grid.scrollLeft=grid.scrollWidth;
}
function profileView(root,input,r,t,history,label,note,stats){
  const {total,days}=stats;
  const mix=breakdown(input.mix??input.rows,r);
  const cache=mix?(100*mix[2]/mix.reduce((a,b)=>a+b)).toFixed(1)+'%':'—';
  let best=0,run=0,last=-Infinity;
  for(const [d] of days){
    run=Date.parse(d)-last===unit?run+1:1;best=Math.max(best,run);last=Date.parse(d);
  }
  hero(label,total?num(total):'—',note,[
    [t('Active days','活跃天数'),days.length],[t('Best streak','最长连续天数'),best],
    [t('Peak day','单日峰值'),days.length?short(Math.max(...days.map(x=>x[1]))):'—'],
    [t('Cache reads','缓存读取'),cache]]);
  if(!days.length){
    el(root,'p',t('No daily records in this range. Missing days are not zeros.','所选日期没有可用明细，缺失日期不计作零。'));return;
  }
  function details(p,s,parts){
    if(parts){
      const box=div(p,'block');el(box,'h3',t('Token mix','Token 构成'));
      const band=div(box,'band'),descriptions=div(box,'line');
      const labels=[t('Input','输入'),t('Output','输出'),t('Cache read','缓存读取'),t('Cache write','缓存写入')];
      parts.forEach((v,i)=>{
        const segment=el(band,'span');segment.style.flexGrow=v;
        const item=div(descriptions,'metric');el(item,'small',labels[i]);el(item,'b',short(v)).title=num(v);
      });
    }
    const grid=div(p,'grid');
    for(const k of ['models','agents']){
      if(!s[k].length)continue;
      const panel=div(grid,'block');el(panel,'h3',k==='models'?t('Models','模型'):t('Agents','工具'));
      table(panel,s[k].map(x=>({...x,name:k==='agents'?(agents[x.name]??x.name):x.name})),t);
    }
  }
  function open(d){
    const range={start:d,end:d},s=countRows(input,range);
    const p=modal(d+'  ·  '+num(s.total)+' tokens');
    if(input.utc&&!input.mix)el(p,'small',t('Splits follow local dates when available.','如有分类明细，按本地日期显示。'));
    details(p,s,breakdown(input.mix??input.rows,range));
  }
  calendar(root,days,t,open);
  if(history){
    const box=div(root,'block'),top=div(box,'line');
    el(top,'h3',t('Daily history','每日用量记录'));
    const body=div(box);
    function draw(order){
      body.replaceChildren();
      const sorted=[...days].reverse();
      if(order==='peak')sorted.sort((a,b)=>b[1]-a[1]);
      let offset=0;
      function page(){
        for(const [date,value] of sorted.slice(offset,offset+31)){
          const line=btn(body,'',()=>open(date),'dayline');
          el(line,'span',date);el(line,'strong',num(value)+'  ›');
        }
        offset+=31;
        if(offset<days.length){const more=btn(body,t('More','更多'),()=>{more.remove();page();});}
      }
      page();
    }
    select(top,[['new',t('Newest','最近')],['peak',t('Most tokens','用量最高')]],'new',draw);draw('new');
  }
  chart(root,days,t);
  if(!history)details(root,stats,mix);
}

export function mount(data,db,service) {
  const scope=by('scope'),root=by('view'),nav=by('nav');
  let zh=data.zh??navigator.language.startsWith('zh');
  const t=(a,b)=>zh?b:a;
  const today=day(Date.now());
  let preset='month',start=today.slice(0,7)+'-01',end=today,tab=data.initialTab??'tracker',board='local';
  let kind='humans',remote,revision=0,loading=false,message='';
  const close=()=>document.querySelector('dialog').close();
  by('dismiss').onclick=close;
  by('lang').onclick=()=>{zh=!zh;render();};
  by('credits').onclick=()=>el(modal(t('Sources and notices','来源与许可')),'pre',db.credits);
  let person=null,history=false,live=null;
  function enter(next){
    person={...next,previous:[preset,start,end,remote,window.scrollY]};
    history=false;render();window.scrollTo(0,0);
  }
  function back(){
    const prev=person.previous,restore=person.restore;
    [preset,start,end,remote]=prev;
    person=null;render(restore);window.scrollTo(0,prev[4]);
  }
  function member(x,restore){
    const utc=Object.fromEntries(Object.entries(x.history??{}).map(([d,v])=>[d,v*1000]));
    enter({name:x.name,score:x.thousands*1000,input:{rows:[],utc,mix:[]},member:true,restore});
  }
  function render(restore){
    const version=++revision;
    document.documentElement.lang=zh?'zh-CN':'en';
    by('lang').textContent=zh?'English':'中文';
    by('mode').textContent=data.readOnly?t('Read only · no submissions','只读对比 · 无投稿'):t('No automatic submissions','不自动投稿');
    by('credits').textContent=t('Sources & licenses','数据来源与许可')+' · '+db.rev.slice(0,8);
    nav.replaceChildren();scope.replaceChildren();root.replaceChildren();by('hero').replaceChildren();
    const tabs=[['tracker',t('Token usage','用量趋势')],['history',t('History','历史')],['boards',t('Leaderboards','排行榜')],['library',t('Models','模型库')],['circles',t('Circles','我的圈子')]];
    if(person){
      btn(nav,t('‹ Back','‹ 返回'),back);
      for(const [key,name] of tabs.slice(0,2))btn(nav,name,()=>{history=key==='history';render();}).setAttribute('aria-pressed',history===(key==='history'));
    }else for(const [id,name] of tabs)btn(nav,name,()=>{tab=id;render();}).setAttribute('aria-pressed',tab===id);
    if(tab==='library')return library(root,db,t);
    const presets=[['today',t('Today','今天')],['yesterday',t('Yesterday','昨天')],['week',t('This week','本周')],['lastWeek',t('Last week','上周')],
      ['seven',t('Last 7 days','近 7 天')],['thirty',t('Last 30 days','近 30 天')],['month',t('This month','本月')],
      ['previous',t('Last month','上月')],['year',t('This year','今年')],['all',t('All time','全部历史')],['custom',t('Custom','自定义')]];
    const change=()=>{live=null;remote=null;loading=false;message='';render();};
    if(!person?.member)select(scope,presets,preset,id=>{preset=id;change();}).setAttribute('aria-label',t('Period','周期'));
    if(!person?.member&&preset==='custom')for(const side of ['from','to']){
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
    const splitNote=data.utc?t(' Splits follow local dates. Ranking uses UTC.',' 分类按本地日期，排名按 UTC。'):'';
    if(person){
      const p=person;
      if(!p.input){
        hero('Tokscale  /  '+p.name,num(p.score),t('Board total · public profile fetched only on request. Tokscale sees your IP and the selected username.','榜单总量 · 手动读取公开资料，Tokscale 可见 IP 和所选用户名。'));
        const load=btn(root,t('Read public history','读取公开历史'),async()=>{
          load.disabled=true;
          try{
            const input=publicDays(await service.profile(p.name.slice(1)));
            if(person===p){p.input=input;render();}
          }catch{load.disabled=false;el(root,'p',t('Profile unavailable. Check download settings or try again later.','资料暂不可用，请检查联网设置或稍后再试。'));}
        },'primary');
        for(const b of data.boards??[]){
          const i=b.names.indexOf(p.name.slice(1));
          if(i!==-1)el(root,'p',b.period+'   ·   '+num(b.scores[i])+' tokens');
        }
        return;
      }
      const personal=countRows(p.input,r);
      if(p.member)personal.total=p.score;
      return profileView(root,p.input,r,t,history,(p.member||p.local?'League':'Tokscale')+'  /  '+p.name,
        p.member?(personal.days.length?t('Shared daily totals · up to 31 dates, rounded down to 1K','自愿分享的每日用量 · 最多 31 天，向下取整到千'):t('Daily history not shared','成员未分享每日明细')):
          p.local?note+splitNote:t('Public profile · totals may differ from earlier snapshots.','公开资料 · 与较早的榜单快照可能有差异。'),personal);
    }
    const api={restore,member,root,btn,el,div,select,modal,close,t,hero,table,short,num,r,stats,partial:data.partial,render,valid:()=>version===revision};
    if(tab==='circles'){
      if(service?.manage && !data.readOnly)return service.manage(api);
      hero('Circles  /  Read only',t('Private mode','私人只读模式'),t('No membership or submission key on this client.','此客户端不创建成员身份，不提交用量。'));
      el(root,'p',t('View listed circle totals under Leaderboards → Groups. Private leaderboards require membership.','在「排行榜 → 圈子」查看自愿公开的圈子总榜。私密榜只向成员开放。'));return;
    }
    const rowsFor=k=>stats[k].map(x=>({...x,name:k==='agents'?(agents[x.name]??x.name):x.name}));
    if(tab==='tracker'||tab==='history')return profileView(root,data,r,t,tab==='history',
      t('Tracker  /  Local tokens incl. cache','本机趋势  /  含缓存 Token'),note+splitNote,stats);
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
      const range=r.key==='all'?'all':r.start+'_'+r.end;
      async function browse(n){
        if(loading)return;
        loading=true;message='';render();
        try{
          const page=await service.page(range,n);
          if(page.period!==(range==='all'?'all':'custom')||page.sortBy!=='tokens'||
            page.pagination.page!==n||page.pagination.limit!==100||page.users.length>100||
            !page.users.every((u,i)=>/^[a-zA-Z0-9_-]{1,100}$/.test(u.username)&&Number.isSafeInteger(u.totalTokens)&&u.totalTokens>=0&&(!i||u.totalTokens<=page.users[i-1].totalTokens)))throw Error();
          if(revision===version+1)live={...page,range};
        }catch{message=t('Check public downloads or try later.','请检查榜单下载设置或稍后重试。');}
        finally{loading=false;render();}
      }
      btn(bar,loading?t('Reading…','读取中…'):t('Browse live pages','逐页查看实时榜'),()=>browse(1)).disabled=loading;
      if(message)el(bar,'small',message);
      if(live?.range===range){
        const {page,totalPages,totalUsers}=live.pagination;
        btn(bar,t('Snapshot','回到快照'),()=>{live=null;render();});
        hero('Tokscale  /  '+t('Live','实时榜'),num(totalUsers)+' '+t('accounts','个账号'),t('Public positions only. Trial ranks require a complete snapshot.','仅显示公开榜位置。本地试排需完整快照。'));
        const controls=div(root,'tools');
        btn(controls,'‹',()=>browse(page-1)).disabled=loading||page<=1;
        el(controls,'span',page+' / '+Math.max(1,totalPages));
        btn(controls,'›',()=>browse(page+1)).disabled=loading||page>=totalPages||page>=999;
        table(root,live.users.map(({username,totalTokens},i)=>({place:100*(page-1)+i+1,name:'@'+username,
          value:totalTokens,open:()=>enter({name:'@'+username,score:totalTokens,live:true})})),t);
        return;
      }
      const b=data.boards?.find(b=>b.period===r.key);
      const size=b?.scores.length;
      const rank=total && size ? 1+b.scores.filter(v=>v>total).length:null;
      hero('Tokscale  /  '+t('local estimate','本地试排'),rank?'#'+rank+' / '+(size+1):'—',
        size?note:t('No verified snapshot for this range. Select Open League or use a cached day or month.','该区间没有完整快照。可选公开联赛或已缓存的日榜、月榜。'),
        [[t('Local tokens','本机用量'),total?short(total):'—'],[t('Public accounts','公开账号'),size??'—']]);
      if(size){
        const rows=b.names.map((name,i)=>({name:'@'+name,open:()=>enter({name:'@'+name,score:b.scores[i]}),value:b.scores[i],place:1+b.scores.filter(x=>x>b.scores[i]).length+Number(total>b.scores[i])}));
        if(rank)rows.splice(rank-1,0,{name:t('You · local','我 · 试排'),value:total,open:()=>enter({name:t('Local','本机'),input:data,local:true}),mine:true,place:rank});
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
      open:kind==='humans'?()=>member(row):null,note:row.users?row.users+' '+t('contributors','人参与'):''}))??[];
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
