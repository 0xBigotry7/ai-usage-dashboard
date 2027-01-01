import { writeOn } from './language.mjs';
import qr from './qr.vendor';
import { API, INVITATIONS, invitationLink } from '../addresses.mjs';
import { day, label, modelBucket } from '../stats.mjs';
import { isLive, liveSender, overview, serialize } from './circle-live.mjs';
const storageKey='league/circles/v1';
const random=bytes=>Array.from(crypto.getRandomValues(new Uint8Array(bytes)),b=>b.toString(16).padStart(2,'0')).join('');
const invitation=/^([a-f0-9]{32})\.([a-f0-9]{64})$/;
// A request that the service did not grant: its HTTP status, or none when no
// usable answer came. The page words it; a browser's own message is in the
// browser's language and names no cause.
class Failure extends Error{
  constructor(action,status){super();this.action=action;this.status=status;}
}
async function request(room,action,key,body,period,signal,current){
  if(!/^(open|[a-f0-9]{32})$/.test(room))throw Error('Invalid room');
  const headers=key?{Authorization:'Bearer '+key}:{};
  if(body)headers['Content-Type']='application/json';
  const url=API+'/v1/circles/'+room+'/'+action+(period?'?'+new URLSearchParams({period}):'');
  const policy=await network().catch(()=>{throw new Failure(action);});
  if((room==='open'&&!body&&!key?policy.feeds:policy.cloud)!==true)
    throw Object.assign(new Failure(action,403),{policy:true});
  if(current && !current())throw new Failure(action);
  const timeout=AbortSignal.timeout(15000);
  const res=await fetch(url,{method:body?'PUT':'GET',headers,body:body?JSON.stringify(body):undefined,
    mode:'cors',referrerPolicy:'no-referrer',cache:'no-store',credentials:'omit',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout})
    .catch(()=>{throw new Failure(action);});
  if(!res.ok)throw new Failure(action,res.status);
  return res.json().catch(()=>{throw new Failure(action);});
}
function explain(e,t){
  if(!(e instanceof Failure))return e.message;
  if(e.policy)return t('Updates require Cloud Sync.','请在「同步与隐私」中开启云端同步。');
  const {action,status}=e;
  if(!status)return t('No answer from the League service. Check the connection and try again.','联赛服务没有回应。请检查网络后重试。');
  if(status===429)return t('Too many requests. Wait a minute and try again.','请求过于频繁，请一分钟后再试。');
  if(status>=500)return t('The League service is unavailable. Try again later.','联赛服务暂时不可用，请稍后再试。');
  if(action==='preview')return t('This invitation has expired or is not valid.','邀请已过期或无效。');
  if(status===422)return t('This name cannot be used here. Choose another one.','这个名字不能用，请换一个。');
  if(status===409&&action==='join')return t('That nickname is taken here, or the invitation has expired or is used up.','该昵称在这里已被使用，或邀请已过期、次数已用完。');
  if(status===409&&action==='score')return t('You hold too many periods on this board. Withdraw one first.','你在本榜保留的周期过多，请先撤回一个。');
  if(lost(e))return t('This key is not a member of this board. You may have been removed, or the circle dissolved.','此密钥不是该榜成员。你可能已被移除，或圈子已解散。');
  return t('The service refused this request.','服务拒绝了这次请求。');
}
// The service no longer knows this key, so trying again cannot help.
const lost=e=>e instanceof Failure&&!e.policy&&[401,403,404].includes(e.status);
export function read(period){return request('open','board',null,null,period);}
function load(clean=true){
  let parsed={};
  try{
    const raw=JSON.parse(localStorage.getItem(storageKey)??'{}');
    if(raw&&typeof raw==='object'&&!Array.isArray(raw))parsed=raw;
  }catch{
    parsed={};
  }
  const state={};
  for(const [id,room] of Object.entries(parsed)){
    if(/^(open|[a-f0-9]{32})$/.test(id)&&room&&typeof room==='object'&&!Array.isArray(room)&&typeof room.key==='string'&&room.key.length>0){
      state[id]=room;
    }
  }
  if(clean)localStorage.setItem(storageKey,JSON.stringify(state));
  return state;
}
function remember(id,value){
  const rooms=load();
  if(value)rooms[id]=value;
  else delete rooms[id];
  localStorage.setItem(storageKey,JSON.stringify(rooms));
}
const heartbeat='league/circles/foreground';
const tickMs=15000;
const savedRooms=()=>load(false);
const enrolled=()=>Object.entries(savedRooms()).some(([id,room])=>isLive(id,room));
async function network(){
  const res=await fetch('../network',{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!res.ok)throw new Error();
  return res.json();
}
async function send(id,key,payload,signal,current){
  try{
    return await request(id,'live',key,payload,null,signal,current);
  }catch(e){
    // A removed member must stop updating even without a visible board.
    // Keep the key available to the owner. A local policy refusal is not
    // evidence that a membership ended.
    const room=savedRooms()[id];
    if(lost(e) && e.status!==404 && isLive(id,room) && room.key===key){
      remember(id,{...room,live:false});
    }
    throw e;
  }
}

// The menu bar and the visible Atlas use the same WebKit origin. Membership
// keys never cross the native bridge or move into collector preferences.
export function backgroundCircles(){
  const active=()=>{
    const time=Number(localStorage.getItem(heartbeat));
    return (!time || Date.now()-time>80000 || time>Date.now()) && enrolled();
  };
  const writer=liveSender({rooms:savedRooms,send,allowed:active});
  return {
    async enabled(){
      if(!active())return false;
      const policy=await network();
      return policy.cloud===true && active();
    },
    async update(){
      if(!active())return;
      const counts=await overview().catch(()=>undefined);
      if(active() && counts)await writer.update(counts);
    },
    stop:writer.stop
  };
}

// One controller per Atlas, not per render. The selected room follows peers
// independently of the local scan, even when this device has no new usage.
export function watchCircles(input,host,modeChanged){
  let active=false,timer,nativeFlag,reading,cached;
  const visible=()=>!document.hidden && !input.card && !input.sample && input.circleEnabled!==false;
  const writer=liveSender({rooms:savedRooms,send,allowed:()=>active && visible(),changed(id,state){
    controller.onStatus?.(id);
    if(state.phase==='synced')controller.onPoll?.(id);
  }});
  function announce(value){
    if(host.native && value!==nativeFlag){
      host.native.postMessage(value?'circles-on':'circles-off');
      nativeFlag=value;
    }
  }
  function beat(){
    if(host.native && active){
      try{
        if(visible())localStorage.setItem(heartbeat,String(Date.now()));
        else localStorage.removeItem(heartbeat);
      }catch{ /* If storage is full the origin lock still serializes writes. */ }
    }
  }
  async function tick(){
    if(!visible())return;
    if(active && !enrolled())reconcile();
    if(active){
      beat();
      // A changed total triggers its own read on acknowledgement. Wait
      // for that decision before starting a second, scheduled board read.
      await receive();
    }
    if(visible())return controller.onPoll?.(undefined,true);
  }
  function schedule(){
    if(visible() && active)timer??=setInterval(tick,tickMs);
    else{clearInterval(timer);timer=undefined;}
  }
  // Reading this snapshot never starts a log scan. A cold overview becomes
  // available on the next regular collector round. Share an in-flight read.
  async function receive(){
    if(!active || !visible())return;
    reading??=overview().then(counts=>({counts}),error=>({reason:error.policy?'offline':'error'}))
      .finally(()=>{reading=undefined;});
    const {counts,reason}=await reading;
    if(!active || !visible())return;
    cached=counts;
    schedule();
    return writer.update(counts,reason);
  }
  function reconcile(){
    const next=enrolled();
    if(next!==active)modeChanged(next);
    active=next;
    announce(active);
    beat();
    schedule();
    return receive();
  }
  const controller={
    get active(){return active;},
    get totals(){return cached;},
    status:writer.status,forget:writer.forget,
    receive,reconcile,
    listen(onPoll,onStatus){
      controller.onPoll=onPoll;
      controller.onStatus=onStatus;
      schedule();
    },
  };
  function resume(){
    if(document.hidden){beat();schedule();return;}
    reconcile();
    controller.onPoll?.();
  }
  window.addEventListener('storage',e=>{
    if(e.key!==storageKey && e.key!==null)return;
    reconcile();
    if(visible())controller.onPoll?.();
  });
  document.addEventListener('visibilitychange',resume);
  window.addEventListener('online',resume);
  window.addEventListener('pagehide',event=>{
    clearInterval(timer);timer=undefined;
    if(!event.persisted)writer.stop();
    if(host.native && active)localStorage.removeItem(heartbeat);
  });
  window.addEventListener('pageshow',event=>{if(event.persisted)resume();});
  reconcile();
  return controller;
}

function drawInvite(canvas,code,title,period,rank,t){
  const ctx=canvas.getContext('2d');
  canvas.width=1200;canvas.height=1500;
  const bg=ctx.createRadialGradient(565,488,30,600,700,900);
  bg.addColorStop(0,'#223152');bg.addColorStop(1,'#060b15');
  ctx.fillStyle=bg;ctx.fillRect(0,0,1200,1500);
  const ink=ctx.createLinearGradient(160,160,1010,750);
  ['#8eecde','#829aff','#c7a4ff','#d7ebff','#86f5dc'].forEach((c,i)=>ink.addColorStop(i/4,c));
  ctx.save();ctx.translate(600,495);ctx.strokeStyle=ink;
  for(let i=0;i<112;i++){
    const f=i/112;
    ctx.rotate(2*Math.PI/112);
    ctx.beginPath();ctx.globalAlpha=.72;ctx.lineWidth=i%8===0?2.5:1.25;
    ctx.ellipse(0,72*Math.cos(f*Math.PI*12),313,184,Math.PI/9,0,Math.PI*2);ctx.stroke();
  }
  ctx.restore();
  function text(label,x,y,font,color='#fff',align='center',width=1050){
    ctx.textAlign=align;ctx.fillStyle=color;ctx.font=font;writeOn(ctx,label,x,y,width);
  }
  text('BurnBoard',72,102,'600 43px system-ui','#fff','left');
  text(code?'CIRCLE INVITE':'CIRCLE CHALLENGE',1128,100,'28px monospace','#a2f2e4','right');
  text(rank?'#'+rank:'∞',600,540,'600 134px system-ui','#c9defd','center',275);
  text(title,600,970,'600 78px system-ui');
  text(period,600,1056,'34px monospace','#adbeda');
  ctx.fillStyle='#334565';ctx.fillRect(75,1140,1050,2);
  text(code?t('Join my circle','加入我的圈子'):t('Can you beat me?','来挑战我吧'),75,1260,'600 58px system-ui','#fff','left',725);
  text('BurnRings',75,1338,'42px system-ui','#cee1ff','left');
  text('npx burnrings',75,1410,'34px monospace','#92efda','left');
  const q=qr(0,'M');
  q.addData(code||'https://github.com/0xBigotry7/burnrings#quick-start');q.make();
  const n=q.getModuleCount(),step=Math.floor(261/(n+8)),length=step*(n+8);
  ctx.fillStyle='white';ctx.fillRect(1125-length,1425-length,length,length);
  ctx.fillStyle='#050914';
  for(let i=0;i<n;i++)for(let j=0;j<n;j++)if(q.isDark(i,j))ctx.fillRect(1125-length+(j+4)*step,1425-length+(i+4)*step,step,step);
}

// Small, static guilloché seals. The number is real text and remains
// readable with a disabled canvas, high contrast or a reduced color gamut.
function drawCrest(canvas,rank){
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  canvas.width=canvas.height=300;
  ctx.translate(150,150);
  ctx.strokeStyle=getComputedStyle(canvas).color;
  const petals=[0,9,7,6][rank];
  for(let i=0;i<32;i++){
    const f=i/31;
    ctx.beginPath();
    for(let j=0;j<=300;j++){
      const angle=j*Math.PI/150;
      const r=103+24*Math.cos(petals*angle+f*3.5)+10*Math.cos(3*angle-5*f);
      const a=angle+.76*f;
      ctx.lineTo(r*Math.cos(a),r*Math.sin(a));
    }
    ctx.closePath();
    ctx.lineWidth=i%8===0?2.6:1.6;
    ctx.globalAlpha=.42+.48*Math.pow(Math.cos(5*f),2);
    ctx.stroke();
  }
}

export function manage(api){
  const {root,btn,el,div,select,modal,close,t,single,hero,table,standings,num,r,render,valid,circles}=api;
  const today=day(Date.now());
  const livePeriod=r.key===today || r.key===today.slice(0,7);
  const autoHint=t('Joining shares your alias and exact totals for today and this month (UTC), including synced usage. Daily history and breakdowns stay private by default.','创建或加入后，圈内成员能看到你的化名，以及今天和本月的 Token 总数（UTC，含已同步用量）。不会自动分享每日历史或分类明细。');
  let {stats,partial}=api;
  let refreshScore;
  api.updateLocal=(next,incomplete)=>{
    stats=next;partial=incomplete;
    refreshScore?.();
  };
  let rooms;
  try{rooms=load();}catch{el(root,'p',t('Local storage required for membership keys.','成员密钥需要本机存储。'));return;}
  const roomEntries=Object.entries(rooms);
  const privateCount=roomEntries.filter(([k])=>k!=='open').length;
  if(!roomEntries.length)hero(t('Circles   /   invitation only','圈子   /   邀请制'),t('Your circles','我的圈子'),
    t('Join a private circle to compare usage automatically.','加入私人圈子，自动比较用量。'),
    [[t('Private circles','私人圈子'),privateCount],[t('Joined boards','已加入榜单'),roomEntries.length],[t('UTC period','UTC 周期'),r.key]]);
  // The service keeps one board per exact period, and these four end today.
  if(['week','seven','thirty','year'].includes(r.id)&&r.start!==r.end)
    el(root,'small',t('This period moves with the date, so it is a new, empty board every UTC day. Today, a month, All time or a custom range keep their scores.','此周期随日期变动，每个 UTC 日都是一个新的空榜。今天、月份、全部历史或自定义区间的榜单会保留成绩。'));
  const toolbar=div(root,'circle-toolbar');
  const switcher=div(toolbar,'circle-pills');
  const actions=div(toolbar,'tools');
  const body=div(root,'block');
  let serial=0,selectedId=null;
  function field(p,title,value='',type='text'){
    const label=el(p,'label',title);const input=el(label,'input');input.type=type;input.value=value;
    return input;
  }
  function error(p,e){
    const note=el(p,'p',explain(e,t));
    note.setAttribute('role','alert');
    return note;
  }
  // One message per button: the next press replaces it.
  function run(b,p,fn){
    let note;
    b.onclick=async()=>{b.disabled=true;note?.remove();try{await fn();}catch(e){note=error(p,e);}finally{b.disabled=false;}};
  }
  const titleOf=(id,title)=>id==='open'?t('Open League','公开联赛'):title;
  function review(title,info,action,danger=false,note) {
    const p=modal(title);
    el(p,'pre',info);
    if(note)el(p,'p',note);
    const yes=btn(p,t('Confirm once','仅确认本次'),null,danger?'danger':'primary');
    run(yes,p,async()=>{if(!valid())return;await action();close();render();});
  }
  function card(title,url,position){
    const p=modal(url?t('Invitation · grants access','邀请卡 · 持有者可加入'):t('Challenge · no access key','挑战卡 · 不含入圈权限'));
    const canvas=el(p,'canvas');
    drawInvite(canvas,url,title,url?t('Scan to install & join','扫码安装并加入'):r.key+' UTC',position,t);
    btn(p,t('Save PNG','保存 PNG'),()=>{
      if(window.webkit?.messageHandlers?.atlas){
        window.webkit.messageHandlers.atlas.postMessage('png:'+canvas.toDataURL().split(',')[1]);return;
      }
      const a=document.createElement('a');a.download=url?'AI-Usage-League-circle-invite.png':'AI-Usage-League-circle-challenge-'+r.key.replace('..','_')+'.png';a.href=canvas.toDataURL();a.click();
    });
    if(url){
      el(p,'p',t('Share only with intended members. The next link replaces this one.','仅分享给受邀者，新链接会替换此链接。'));
      el(p,'pre',url);
      const copy=btn(p,t('Copy link','复制链接'));
      run(copy,p,async()=>{await navigator.clipboard.writeText(url);copy.textContent=t('Copied','已复制');});
    }
  }
  function identity(p){
    const alias=field(p,t('Nickname · 1–24 characters','圈内昵称 · 1–24 字符'),'Orbit '+random(3));
    el(p,'p',t('Use a pseudonym. The service sees your IP and a random per-board credential. Keep client storage until you leave.','请使用化名。服务可见 IP 和本榜随机凭据，退出前请保留本机存储。'));
    return alias;
  }
  function enroll(p,id,code,title,listed,create){
    if(id!=='open')el(p,'p',autoHint,'circle-disclosure');
    const alias=identity(p);
    const join=btn(p,create?t('Create circle','确认创建'):t('Confirm membership','确认加入'),null,'primary');
    run(join,p,async()=>{
      const name=label(alias.value),roomTitle=create?label(title.value):title;
      if(!roomTitle)throw Error(t('The circle name takes 1–24 letters, numbers, spaces or . _ - \' ·','圈名须为 1–24 个文字、数字、空格或 . _ - \' ·'));
      if(!name)throw Error(t('The nickname takes 1–24 letters, numbers, spaces or . _ - \' ·','昵称须为 1–24 个文字、数字、空格或 . _ - \' ·'));
      const payload=create?{title:roomTitle,alias:name,listed:listed.checked}:code?{alias:name,code}:{alias:name};
      const saved=load()[id];
      if(saved&&!saved.pending)throw Error(t('Already joined','已加入'));
      // The key is kept before it is sent. If the answer is lost, the next
      // attempt repeats the request with the same key and the service agrees.
      const key=saved?.key??random(32);
      const privateBoard=id!=='open';
      remember(id,{title:roomTitle,key,pending:true,...(privateBoard?{live:true}:{})});
      let result;
      try{result=await request(id,create?'create':'join',key,payload);}
      catch(e){
        // A refusal is final and leaves nothing to keep. "Too many requests" refuses
        // only this attempt: an earlier one may have been carried out.
        if(e.status>=400&&e.status<500&&e.status!==429)remember(id,null);
        throw e;
      }
      remember(id,{title:roomTitle,key,...(privateBoard && result.live===true?{live:true}:{})});
      circles?.reconcile();
      close();
      api.selectRoom?.(id);
      if(privateBoard && !livePeriod && api.showPeriod)api.showPeriod('month');
      else render(id);
    });
  }
  function openCreateModal(){
    const p=modal(t('New private circle','新建私人圈子'));
    const title=field(p,t('Name · 1–24 characters','圈名 · 1–24 字符'));
    title.placeholder=t('e.g. Core AI Team','例如：核心研发小队');
    const listed=field(p,t('List the name and summed scores in Groups after 3 entries','满 3 人后在圈子总榜公开圈名和总量'),'', 'checkbox');
    el(p,'p',t('Only members see individual scores. Listing is fixed at creation.','个人成绩仅成员可见。是否公开汇总在创建时确定。'));
    enroll(p,random(16),null,title,listed,true);
  }
  function openJoinModal(){
    const p=modal(t('Invitation','邀请'));
    const link=field(p,t('Paste link or code','粘贴链接或邀请码'));
    link.placeholder=INVITATIONS+'#...';
    const see=btn(p,t('Preview · send code only','预览 · 只发送邀请码'),null,'primary');
    run(see,p,async()=>{
      const parsed=invitation.exec(link.value.trim().split('#').at(-1).trim());
      if(!parsed)throw Error(t('Invalid invitation','无效邀请'));
      const [,id,code]=parsed;
      if(rooms[id]&&!rooms[id].pending)throw Error(t('Already joined','已加入'));
      const info=await request(id,'preview',random(32),{code});
      if(!info||typeof info.title!=='string'||!info.title||!Number.isFinite(info.expires)||!Number.isFinite(new Date(info.expires).getTime()))
        throw new Failure('preview',404);
      const join=modal(info.title);
      el(join,'p',info.listed?t('Circle totals are public at three scores.','满三人后公开圈名和总量。'):t('Members only','仅成员可见'));
      el(join,'p',t('Expires ','过期时间 ')+new Date(info.expires).toISOString().slice(0,16).replace('T',' ')+' UTC');
      enroll(join,id,code,info.title,false,false);
    });
  }
  function openLeagueModal(){
    const p=modal(t('Public pseudonymous board','公开化名榜'));
    el(p,'p',t('At 20 entries, anyone can see your alias and rounded total. Separate from anonymous Community.','满 20 份成绩后所有人可看到化名和取整用量，独立于匿名社区榜。'));
    enroll(p,'open',null,'Open League',false,false);
  }
  if(roomEntries.length){
    btn(actions,t('New circle','新建圈子'),openCreateModal);
    btn(actions,t('Join circle','加入圈子'),openJoinModal);
    if(!rooms.open)btn(actions,t('Join Open League','加入公开联赛'),openLeagueModal);
  }else toolbar.hidden=true;
  function score(id,room,info,stats){
    const p=modal(t('Review one score','预览单次投稿'));
    el(p,'b',titleOf(id,info.title)+' · '+info.alias);
    // Servers predating two-person boards only accept the original payload.
    const pair=id!=='open' && info.scoreMinimum===2;
    if(id==='open'){
      el(p,'p',t('Public alias and rounded total at 20 entries.','满 20 人公开化名与千位取整总量。'));
    }else{
      el(p,'p',pair
        ?t('Members can see your alias and rounded total once two members submit for the same period.','有 2 人提交本期成绩后，圈内成员可见你的化名和用量（向下取整至千位）。')
        :t('Members see your alias and rounded score at 3 entries.','满 3 人后成员可见你的化名和千位取整用量。'));
      if(info.listed)el(p,'p',t('Circle totals are public at three scores.','满三人后公开圈名和总量。'));
    }
    if(room.live && livePeriod)el(p,'small',t('Sharing details replaces your live total for this period. Withdraw that score to resume automatic ranking.','分享明细会用这份成绩替换本期自动统计。恢复自动排名前，需要先撤回这份成绩。'));
    const daily=field(p,id==='open'
      ?t('Publish daily totals with my alias (last 31 recorded days, rounded down to 1K)','公开化名下最近 31 个记录日的每日用量（向下取整到千）')
      :t('Show members my daily totals under my alias (last 31 recorded days, rounded down to 1K)','向成员分享化名下最近 31 个记录日的每日用量（向下取整到千）'),'', 'checkbox');
    const detail=field(p,t('Include model and agent totals for aggregate charts','附带模型和工具分类汇总用于统计'),'', 'checkbox');
    el(p,'p',t('Small groups may reveal individual usage. Updating replaces the previous score for this window. Scores expire in 90 days.','小圈子可能推断个人使用情况。重复提交覆盖本区间成绩，90 天后清理。'));
    const preview=el(p,'pre');
    const breakdown=rows=>Object.fromEntries(rows.filter(x=>x.value>=1000).map(x=>[x.name,Math.floor(x.value/1000)]));
    // The service refuses a score with any other model name.
    const models=new Map();
    for(const x of stats.models)models.set(modelBucket(x.name),(models.get(modelBucket(x.name))??0)+x.value);
    const payload=()=>({
      ...(pair?{minimum:2}:{}),
      ...(daily.checked?{history:Object.fromEntries(stats.days.slice(-31).filter(([,v])=>v>=1000).map(([d,v])=>[d,Math.floor(v/1000)]))}:{}),
      period:r.key,thousands:Math.floor(stats.total/1000),models:detail.checked?breakdown([...models].map(([name,value])=>({name,value}))):{},agents:detail.checked?breakdown(stats.agents):{}});
    daily.onchange=detail.onchange=()=>preview.textContent=JSON.stringify(payload(),null,2);
    detail.onchange();
    const confirm=btn(p,t('Submit only to this board','仅向本榜提交一次'),null,'primary');
    run(confirm,p,async()=>{
      if(!valid())return;
      await serialize(id,()=>request(id,'score',room.key,payload()));
      if(room.live){circles?.forget(id);circles?.receive();}
      close();await open(id);
    });
  }
  function updatePills(){
    for(const pill of switcher.querySelectorAll('button')){
      pill.setAttribute('aria-pressed',pill.dataset.room===selectedId);
    }
  }
  // The member's side stays put when the lead changes. Keep both full
  // numbers readable in close races even when the abbreviated labels match.
  function comparison(parent,ranked,own,place){
    const compact=api.short??num;
    const duel=div(parent,'circle-duel');
    const next=place===1?ranked.find(x=>!x.self):ranked.filter(x=>x.value>own.value).at(-1);
    const tied=place===1 && ranked.some(x=>!x.self && x.value===own.value);
    const gap=next?Math.abs(own.value-next.value):0;
    const caption=tied?t('Tied','并列'):place===1?t('Lead','领先'):t('Gap to next rank','距上一名');
    function side(person,other){
      const box=div(duel,other?'duel-side rival':'duel-side');
      const heading=div(box,'duel-name');
      const rank=other?(tied?1:place===1?2:1):place;
      el(heading,'em','#'+rank);
      btn(heading,person.name,person.open);
      if(!other)el(heading,'small',t('Me','我'),'circle-badge');
      el(box,'strong',compact(person.value)).title=num(person.value);
      el(box,'small',num(person.value)+' Tokens');
    }
    side(own,false);
    const center=div(duel,'duel-center');
    if(api.ribbon){
      const canvas=el(center,'canvas');
      canvas.setAttribute('aria-hidden','true');
      api.ribbon(canvas,3);
    }
    const diff=div(center,'duel-gap');
    el(diff,'span',caption);
    if(!tied && next)el(diff,'b',compact(gap)).title=num(gap);
    side(next,true);
    const bar=div(duel,'duel-meter');
    for(const person of [own,next]){
      const track=el(bar,'span');
      if(track.style)track.style.flexGrow=String(own.value+next.value ? person.value/(own.value+next.value) : .5);
    }
  }

  // A pair is a property of the circle, not of today's participation.
  // If a tie crosses the podium, use the shared ranking table: placing one
  // tied member above (or instead of) another would invent a tie-break.
  function groupSummary(parent,ranked,own,place){
    const compact=api.short??num;
    const podium=ranked.length>=3 && ranked.slice(1,4).every((p,i)=>p.value<ranked[i].value);
    if(podium){
      const stage=div(parent,'circle-podium');
      for(const [i,person] of ranked.slice(0,3).entries()){
        const step=div(stage,'circle-step step-'+(i+1)+(person.self?' self':''));
        const crest=div(step,'step-crest');
        const canvas=el(crest,'canvas');
        canvas.setAttribute('aria-hidden','true');
        if(canvas.getContext)drawCrest(canvas,i+1);
        el(crest,'em','#'+(i+1));
        const label=btn(step,person.name,person.open,'step-name');
        label.title=person.self?person.name+' · '+t('Me','我'):person.name;
        el(step,'strong',compact(person.value));
        el(step,'small',num(person.value)+' Tokens');
      }
    }
    if(own){
      const line=div(parent,'circle-position');
      el(line,'span',t('Your rank','你的名次'));
      el(line,'b','#'+place+' / '+ranked.length);
      if(ranked.some(x=>!x.self && x.value===own.value))el(line,'span',t('Tied','并列'));
      const ahead=place===1;
      const neighbor=ahead?ranked[1]:ranked[place-2];
      if(neighbor && neighbor.value!==own.value){
        const distance=Math.abs(own.value-neighbor.value);
        el(line,'span',ahead?t('Lead','领先'):t('Gap to next rank','距上一名'),'circle-distance');
        el(line,'strong',compact(distance)).title=num(distance)+' Tokens';
      }
    }
    return podium;
  }

  let memberList={};
  let busy=false, repeat=false, previous, lastRead, statusLine, retryAt=0, problem, manager, listMode='humans';
  function displayStatus(){
    if(!statusLine)return;
    const state=circles?.status(selectedId)??{};
    const paused=rooms[selectedId]?.live!==true;
    const message=problem || (paused?t('Updates paused','已暂停更新')
      :state.phase==='offline'?t('Updates require Cloud Sync.','请在「同步与隐私」中开启云端同步。')
      :state.phase==='error'?t('Could not update. Retrying automatically.','更新失败，正在自动重试。')
      :!livePeriod?t('Today and this month update automatically. Other periods are manual.','今天和本月自动更新，其他时段可手动提交。')
      :state.phase==='sending'?t('Updating…','更新中…')
      :state.phase!=='synced'?t('Waiting for the next Overview update','等待总览自动更新')
      :state.manual.includes(r.key)?t('Withdraw the previous score to use automatic ranking for this period.','撤回之前手动提交的成绩后，即可恢复本期自动排名。')
      :state.skipped.includes(r.key)?t('Your previous total is higher. It stays on the board.','上次的总量更高，榜单会保留上次的数值。')
      :null);
    statusLine.dataset.live=String(!message);
    const basis=circles?.totals?.partial?t('Counted so far','已统计'):t('Live','实时');
    statusLine.textContent=message || basis+' · '+t('Last update','上次更新')+' '+lastRead.toTimeString().slice(0,8);
  }
  function setLive(id,value){
    const latest=load(false)[id];
    if(!latest || latest.key!==rooms[id].key || latest.pending || id==='open')return;
    rooms[id]={...latest,live:value};
    remember(id,rooms[id]);
    circles?.forget(id);
    circles?.reconcile();
  }
  let unchanged=0,nextCheck=0;
  function poll(id,scheduled=false){
    if(!valid() || globalThis.document?.hidden || (id && id!==selectedId) || !selectedId || selectedId==='open')return;
    const latest=load(false)[selectedId];
    if(latest?.key!==rooms[selectedId].key || latest?.live!==rooms[selectedId].live)return render();
    if(!latest?.live || Date.now()<retryAt || globalThis.document?.querySelector('dialog[open]'))return;
    if(api.currentPeriod && (api.currentPeriod()!==r.key || today!==day(Date.now())))return render();
    if(scheduled && Date.now()<nextCheck)return;
    if(busy){if(!scheduled)repeat=true;return;}
    return open(selectedId,true);
  }
  let pendingUpdate;
  circles?.listen(poll,id=>{if(valid() && id===selectedId){displayStatus();pendingUpdate?.();}});

  async function open(id,quiet=false){
    const seq=++serial;
    if(!quiet){
      if(id!==selectedId){listMode='humans';memberList={};}
      selectedId=id;
      api.selectRoom?.(id);
      updatePills();
      previous=statusLine=problem=manager=refreshScore=undefined;
      retryAt=unchanged=nextCheck=0;
      repeat=false;
      body.replaceChildren();el(body,'p',t('Reading…','读取中…'));
    }
    busy=true;
    const started=Date.now();
    const room=rooms[id];
    try{
      const info=await request(id,'board',room.key,null,r.key);
      if(!valid()||seq!==serial || load(false)[id]?.key!==room.key)return;
      // Open League answers every reader, and names the alias only of a member.
      if(info.alias===undefined)throw new Failure('board',403);
      if(room.pending){
        delete room.pending;
        if(info.live!==true || id==='open')delete room.live;
        remember(id,room);
        circles?.reconcile();
      }
      const snapshot=JSON.stringify(info);
      problem=undefined;
      lastRead=new Date();
      // Keep watching active peers every 15s. After a quiet minute, wait
      // 30s then 60s. Local writes, refocus and membership changes bypass
      // this delay. Allow for short scheduling jitter on the host timer.
      const same=quiet && snapshot===previous;
      unchanged=same?unchanged+1:0;
      nextCheck=started+tickMs*(unchanged<4?1:unchanged===4?2:4)-1000;
      if(same){displayStatus();return;}
      if(quiet && (manager?.open || globalThis.document?.querySelector('dialog[open]')))return;
      previous=snapshot;
      body.replaceChildren();
      const supported=id!=='open' && info.live===true;
      const automatic=supported && room.live===true;
      const live=automatic && livePeriod;
      const head=div(body,'circle-head'),headLeft=div(head);
      el(headLeft,'h2',titleOf(id,info.title));
      const badges=div(headLeft,'circle-badges');
      el(badges,'span',info.alias,'circle-badge');
      el(badges,'span',info.members+' '+(single(info.members)?t('member','名成员'):t('members','名成员')),'circle-badge');
      el(badges,'span',r.key+' UTC','circle-badge');
      if(info.admin)el(badges,'span',t('Admin','管理员'),'circle-badge admin');
      if(id==='open')el(badges,'span',t('Public','公开'),'circle-badge listed');
      else el(badges,'span',info.listed?t('Listed totals','公开汇总'):t('Members only','仅成员可见'),info.listed?'circle-badge listed':'circle-badge');
      const row=div(head,'tools');
      if(supported){
        statusLine=el(row,'small','','circle-status');
        displayStatus();
        const action=automatic?t('Pause updates','暂停更新'):room.live===false?t('Resume updates','恢复更新'):t('Enable automatic ranking','开启自动排名');
        btn(row,action,()=>{
          setLive(id,!automatic);
          if(!automatic && !livePeriod && api.showPeriod)return api.showPeriod('month');
          return open(id);
        },automatic?'':'primary').title=t('Automatic ranking','自动排名');
        if(room.live===undefined)el(body,'small',autoHint);
      }
      const board=div(body,'circle-results');
      board.setAttribute('aria-live','polite');
      const tools=div(body,'tools circle-sharing');
      let control=body;
      if(supported){
        manager=el(body,'details',undefined,'circle-manage');
        el(manager,'summary',t('Manage circle','管理圈子'));
        control=div(manager,'circle-controls');
        el(control,'small',autoHint);
      }
      const edit=div(control,'tools');
      const publish=btn(supported?edit:row,live?t('Share details','分享明细'):t('Review my score','预览成绩'),()=>score(id,room,info,stats),live?'':'primary');
      const requirement=el(control,'small',t('Read a complete report with at least 1,000 tokens first.','请先读取至少 1,000 Token 的完整报告。'));
      refreshScore=()=>{
        publish.disabled=partial || stats.total<1000 || stats.total>1e13;
        requirement.hidden=!publish.disabled;
      };
      refreshScore();
      const act=(name,action,payload,remove=false)=>btn(edit,name,()=>review(name,titleOf(id,info.title)+' · '+(payload.alias??payload.period??info.alias),async()=>{
        if(load(false)[id]?.live)setLive(id,false);
        await serialize(id,async()=>{
          await request(id,action,room.key,payload);
          if(remove && load(false)[id]?.key===room.key)remember(id,null);
        });
        circles?.reconcile();
      },true,automatic&&!remove?t('Withdrawing pauses automatic updates in this circle.','撤回后，这个圈子的自动更新会暂停。'):undefined),'danger');
      act(t('Withdraw this score','撤回本期成绩'),'withdraw',{period:r.key});
      pendingUpdate=undefined;
      const ownTotal=info.tokens??(info.thousands==null?null:info.thousands*1000);
      if(info.limited && live && info.members===2 && info.minimum===2){
        const pair=div(board,'circle-duel circle-pending');
        const left=div(pair,'duel-side');
        el(left,'b',info.alias);
        const value=el(left,'strong');
        const note=el(left,'small');
        const center=div(pair,'duel-center');
        if(api.ribbon){
          const canvas=el(center,'canvas');
          canvas.setAttribute('aria-hidden','true');
          api.ribbon(canvas,3);
        }
        el(div(center,'duel-gap'),'span',info.size+' / 2');
        const right=div(pair,'duel-side rival');
        el(right,'b',info.roster?.find(name=>name!==info.alias)??t('Other member','另一位成员'));
        el(right,'strong','—');
        const peerReady=ownTotal===null && info.size===1;
        el(right,'small',peerReady?t('Synced','已同步'):t('Waiting for their device','等待对方设备同步'));
        el(board,'small',t('Both devices need the updated app. The comparison appears automatically.','两台设备都需运行支持自动排名的版本。同步后会自动显示对比。'),'duel-help');
        const drawOwn=()=>{
          const local=circles?.totals;
          const n=ownTotal??(r.key===today?local?.today:local?.month);
          value.textContent=n==null?'—':(api.short??num)(n);
          note.textContent=n==null?t('Waiting for the next Overview update','等待总览自动更新'):
            num(n)+' Tokens · '+(ownTotal==null?t('Overview','总览'):t('Synced','已同步'));
        };
        pendingUpdate=drawOwn;
        drawOwn();
      }else if(info.limited){
        const prog=div(board,'circle-progress');
        const pline=div(prog,'line');
        el(pline,'strong',live && info.minimum===2?(info.members===1?t('Invite a friend to start comparing.','邀请一位好友，就能开始比较用量。'):ownTotal===null?t('Waiting for your usage','等待你的用量'):t('Waiting for another member’s usage','等待其他成员的用量')):t('Results unlock at ','公布门槛 ')+info.minimum+t(' scores.',' 份成绩。'));
        // A service that has not been updated yet does not say how many scores it holds.
        if(info.size!==undefined){
          el(pline,'small',info.size+' / '+info.minimum);
          const m=el(prog,'meter');m.max=info.minimum;m.value=info.size;
          if(live){
            if(ownTotal!==null)el(prog,'small',t('Your total','你的总用量')+' · '+num(ownTotal)+' Tokens');
          }else el(prog,'small',info.thousands?t('Your score has arrived · ','你的成绩已收到 · ')+num(info.thousands*1000):t('No score from you for this period yet.','你还没有提交本期成绩。'));
        }
        if(id!=='open' && info.scoreMinimum===2 && info.minimum===3){
          el(prog,'small',t('Older scores need three entries. Resubmit them with the latest app to rank with two.','旧版提交的成绩仍需满 3 人才展示。用新版重新提交这些成绩，2 人就能看排名。'));
        }
        if(info.admin&&info.roster?.length){
          const chips=div(prog,'chips');
          for(const name of info.roster)el(chips,'span',name,'chip');
        }
      }else{
        // The member's own entry is a real row of the board: `self` marks it, and
        // it keeps its place and its share. `mine` is for a trial row beside a board.
        const ranked=(Array.isArray(info.humans)?info.humans:[]).map(x=>({...x,value:x.tokens??x.thousands*1000,self:x.name===info.alias,open:()=>api.member(x,id)}));
        const own=ranked.find(x=>x.self);
        const pair=supported && info.members===2 && ranked.length===2 && !!own;
        const place=own && (own.place??1+ranked.filter(x=>x.value>own.value).length);
        if(own){
          // A board longer than one answer sends the place of a row below its top.
          if(place<=ranked.length)api.standing?.(ranked.map(x=>x.value),own.value);
          // A service that has not been updated yet sends no size.
          if(pair)comparison(board,ranked,own,place);
          btn(tools,t('Challenge card','挑战卡'),()=>card(id==='open'?'Open League':t('Private circle','私人圈子'),null,place+'/'+(info.size??ranked.length)));
        }
        if(!pair){
          const podium=supported && groupSummary(board,ranked,own,place);
          const splits=!supported || info.models?.length || info.agents?.length;
          if(!podium || ranked.length>3 || splits)drawStandings(board,ranked,splits);
        }
      }
      function drawStandings(parent,ranked,splits){
        if(!splits && standings){
          standings(parent,ranked,t,'humans',memberList,ranked);
          return;
        }
        const sub=div(parent,'tools subtabs');
        const list=div(parent);
        const modes=[['humans',t('Members','成员')],['models',t('Models','模型')],['agents',t('Agents','工具')]];
        const drawList=k=>{
          listMode=k;
          [...sub.children].forEach((b,i)=>b.setAttribute('aria-pressed',modes[i][0]===k));
          list.replaceChildren();
          const entries=k==='humans'?ranked:(Array.isArray(info[k])?info[k]:[]).map(x=>({...x,value:x.thousands*1000}));
          if(!entries.length){
            el(list,'p',id!=='open' && k!=='humans' && info.size<3
              ?t('Each model or tool needs three contributors.','同一模型或工具需至少 3 人提交后才显示汇总。')
              :t('No optional breakdowns yet.','尚无分类汇总。'));
            return;
          }
          if(standings)standings(list,entries,t,k,k==='humans'?memberList:{},entries);
          else table(list,entries,t);
        };
        for(const [k,label] of modes)btn(sub,label,()=>drawList(k));
        drawList(listMode);
      }
      if(supported)el(tools,'small',t('Only members can see these rankings.','排名仅圈内成员可见。'));
      if(info.admin){
        const activeInvite=info.expires>Date.now()?info.remaining:0;
        const forgetInvitation=()=>{
          const latest=load()[id];
          if(latest){delete latest.inviteUrl;remember(id,latest);}
        };
        if(room.inviteUrl&&activeInvite>0){
          const link=invitationLink(room.inviteUrl);
          const bar=div(control,'circle-invite-bar');
          el(bar,'code',link);
          const copyBtn=btn(bar,t('Copy link','复制链接'));
          run(copyBtn,control,async()=>{await navigator.clipboard.writeText(link);copyBtn.textContent=t('Copied','已复制');});
          btn(bar,t('Invite QR card','邀请二维码卡'),()=>card(info.title,link));
        }
        const line=div(control,'tools');
        el(control,'small',t('Active invitation uses left · ','邀请剩余次数 · ')+activeInvite);
        btn(tools,t('New invitation','创建新邀请'),()=>{
          const p=modal(t('Replace previous link','替换原有链接'));
          const days=field(p,t('Days (1–30)','有效天数（1–30）'),'7','number');
          const uses=field(p,t('Uses (1–500)','次数（1–500）'),'10','number');
          days.min=uses.min=1;days.max=30;uses.max=500;days.required=uses.required=true;
          const create=btn(p,t('Generate','生成'),null,'primary');
          run(create,p,async()=>{
            if(!days.checkValidity()||!uses.checkValidity())throw Error(t('Use 1 to 30 days and 1 to 500 uses, in whole numbers.','天数须为 1–30，次数须为 1–500，且为整数。'));
            const code=random(32);
            await request(id,'invite',room.key,{code,days:+days.value,uses:+uses.value});
            const url=INVITATIONS+'#'+id+'.'+code;
            remember(id,{...(load()[id]??room),inviteUrl:url});
            rooms=load();
            card(info.title,url);await open(id);
          });
        },'primary');
        if(activeInvite>0){
          btn(line,t('Revoke invitation','撤销邀请'),()=>review(t('Revoke invitation','撤销邀请'),info.title,async()=>{
            await request(id,'revoke',room.key,{});forgetInvitation();
          },true),'danger');
        }
        const others=(Array.isArray(info.roster)?info.roster:[]).filter(a=>a!==info.alias);
        if(others.length){
          const who=select(line,others.map(x=>[x,x]),others[0],()=>{});
          who.setAttribute('aria-label',t('Member','成员'));
          btn(line,t('Remove member','移除成员'),()=>review(t('Remove member & scores?','删除成员和成绩？'),who.value,async()=>{
            await request(id,'remove',room.key,{alias:who.value});forgetInvitation();
          },true,activeInvite>0&&t('The active invitation is revoked as well, so that it cannot be used to come back.','当前邀请也会一并撤销，以免对方凭它重新加入。')),'danger');
        }
        act(t('Dissolve circle & delete scores','解散圈子并删除成绩'),'dissolve',{},true);
      }else act(t('Leave & delete my scores','退出并删除我的成绩'),'leave',{},true);
    }catch(e){
      if(!valid()||seq!==serial)return;
      if(e.status===429)retryAt=Date.now()+60000;
      if(quiet && previous && !lost(e)){
        problem=explain(e,t);
        displayStatus();
        return;
      }
      if(lost(e) && room.live && !room.pending)setLive(id,false);
      // The join this key was saved for never reached the service.
      if(room.pending&&lost(e)){remember(id,null);render();return;}
      body.replaceChildren();error(body,e);
      // The key is the only way back to this board and to the scores on it.
      // Giving it up is offered only once the service has said it is no use.
      if(lost(e))btn(body,t('Forget local key','忘记本地密钥'),()=>review(t('Lose access? This does not delete remote scores.','确认放弃访问？不会删除远端成绩。'),titleOf(id,room.title),()=>remember(id,null),true),'danger');
      else{
        const actions=div(body,'tools');
        btn(actions,t('Try again','重试'),()=>open(id),'primary');
        if(isLive(id,room))btn(actions,t('Pause updates','暂停更新'),()=>{
          setLive(id,false);
          render(id);
        });
      }
    }finally{
      if(seq===serial){
        busy=false;
        if(repeat){repeat=false;void poll(id);}
      }
    }
  }
  for(const [id,room] of roomEntries){
    const pill=btn(switcher,'',()=>open(id),'circle-pill');
    pill.dataset.room=id;
    el(pill,'span',titleOf(id,room.title));
    el(pill,'small',id==='open'?t('Public','公开'):t('Private','私密'));
  }
  if(roomEntries.length<=1)switcher.hidden=true;
  if(api.restore && Object.hasOwn(rooms,api.restore))return open(api.restore);
  const firstLive=roomEntries.find(([id,room])=>isLive(id,room));
  if(firstLive)return open(firstLive[0]);
  if(roomEntries.length)return open(roomEntries[0][0]);
  body.replaceChildren();
  const launch=div(body,'circle-launch-grid');
  const c1=div(launch,'circle-launch-card');
  const c1Top=div(c1);
  el(c1Top,'h3',t('Create a private circle','创建私人圈子'));
  el(c1Top,'p',t('Compare with a friend as you work. Rankings update automatically.','邀请一位好友，边用边比，排名自动更新。'));
  btn(c1,t('Create circle','创建圈子'),openCreateModal,'primary');
  const c2=div(launch,'circle-launch-card');
  const c2Top=div(c2);
  el(c2Top,'h3',t('Join with an invitation','用邀请码加入'));
  el(c2Top,'p',t('Have an invite link or code? Preview the circle details first before creating your local membership key.','收到邀请链接或邀请码？可先预览圈子信息，再生成本机密钥加入。'));
  btn(c2,t('Join by invitation','通过邀请加入'),openJoinModal);
  const c3=div(launch,'circle-launch-card');
  const c3Top=div(c3);
  el(c3Top,'h3',t('Open League','公开联赛'));
  el(c3Top,'p',t('Join the public pseudonymous board under a chosen nickname. Scores are always submitted manually.','以自选化名加入公开榜，每次成绩均需手动确认后提交。'));
  btn(c3,t('Join Open League','加入公开联赛'),openLeagueModal);
  // Keys stay in the storage of the place the League was opened from.
  el(body,'small',t('Circles joined in the Mac app, in another browser or under another address (localhost instead of 127.0.0.1, or the reverse) are kept there and do not appear here.','在 Mac 应用、其他浏览器或其他地址（localhost 与 127.0.0.1 互不相通）加入的圈子保存在那里，不会显示在这里。'));
  el(body,'small',t('Membership, scores and optional breakdowns are independent of the anonymous community. Leave before clearing app storage.','成员身份、成绩和可选分类独立于匿名社区。清除本机存储前请先退出。'));
}

// Only a deliberate selection of a cached public name can request a profile.
export const avatar=id=>local("avatar/"+id);
export const profile=name=>local('profile/'+encodeURIComponent(name));
export const page=(range,n)=>local('page/'+range+'/'+n);
async function local(path){
  const response=await fetch('../'+path,{
    method:'POST',credentials:'omit',headers:{'X-League-Local':'scan'}
  });
  if(!response.ok)throw Error();
  return response.json();
}
