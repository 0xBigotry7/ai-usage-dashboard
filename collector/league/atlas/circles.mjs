import { writeOn } from './language.mjs';
import qr from './qr.vendor';
const base='https://league-api.sailinglabs.ai';
const storageKey='league/circles/v1';
const random=bytes=>Array.from(crypto.getRandomValues(new Uint8Array(bytes)),b=>b.toString(16).padStart(2,'0')).join('');
const accepted=/^[\p{L}\p{N}][\p{L}\p{N} _.\-]{0,23}$/u;
const invitation=/^([a-f0-9]{32})\.([a-f0-9]{64})$/;
async function request(room,action,key,body,period){
  if(!/^(open|[a-f0-9]{32})$/.test(room))throw Error('Invalid room');
  const headers=key?{Authorization:'Bearer '+key}:{};
  if(body)headers['Content-Type']='application/json';
  const url=base+'/v1/circles/'+room+'/'+action+(period?'?'+new URLSearchParams({period}):'');
  const res=await fetch(url,{method:body?'PUT':'GET',headers,body:body?JSON.stringify(body):undefined,
    mode:'cors',referrerPolicy:'no-referrer',cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15000)});
  const result=await res.json();
  if(!res.ok)throw Error(result.error??'Request failed ('+res.status+')');
  return result;
}
export function read(period){return request('open','board',null,null,period);}
function load(){
  const state=JSON.parse(localStorage.getItem(storageKey)??'{}');
  localStorage.setItem(storageKey,JSON.stringify(state));
  return state;
}
function remember(id,value){
  const rooms=load();
  if(value)rooms[id]=value;
  else delete rooms[id];
  localStorage.setItem(storageKey,JSON.stringify(rooms));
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
  text('AI Usage League',72,102,'600 43px system-ui','#fff','left');
  text(code?'CIRCLE INVITE':'CIRCLE CHALLENGE',1128,100,'28px monospace','#a2f2e4','right');
  text(rank?'#'+rank:'∞',600,540,'600 134px system-ui','#c9defd','center',275);
  text(title,600,970,'600 78px system-ui');
  text(period,600,1056,'34px monospace','#adbeda');
  ctx.fillStyle='#334565';ctx.fillRect(75,1140,1050,2);
  text(code?t('Join my circle','加入我的圈子'):t('Can you beat me?','来挑战我吧'),75,1260,'600 58px system-ui','#fff','left',725);
  text('AI Usage Dashboard',75,1338,'42px system-ui','#cee1ff','left');
  text('npx ai-usage-hub',75,1410,'34px monospace','#92efda','left');
  const q=qr(0,'M');
  q.addData(code||'https://github.com/0xBigotry7/ai-usage-dashboard#quick-start');q.make();
  const n=q.getModuleCount(),step=Math.floor(261/(n+8)),length=step*(n+8);
  ctx.fillStyle='white';ctx.fillRect(1125-length,1425-length,length,length);
  ctx.fillStyle='#050914';
  for(let i=0;i<n;i++)for(let j=0;j<n;j++)if(q.isDark(i,j))ctx.fillRect(1125-length+(j+4)*step,1425-length+(i+4)*step,step,step);
}

export function manage(api){
  const {root,btn,el,div,select,modal,close,t,hero,table,standings,r,stats,partial,render,valid}=api;
  let rooms;
  try{rooms=load();}catch{el(root,'p',t('Local storage required for membership keys.','成员密钥需要本机存储。'));return;}
  const roomEntries=Object.entries(rooms);
  const privateCount=roomEntries.filter(([k])=>k!=='open').length;
  hero(t('Circles   /   invitation only','圈子   /   邀请制'),t('Your circles','我的圈子'),
    t('Every board has its own key. Joining does not share a score.','每个榜使用独立随机凭据。加入不会发送成绩。'),
    [[t('Private circles','私人圈子'),privateCount],[t('Joined boards','已加入榜单'),roomEntries.length],[t('UTC period','UTC 周期'),r.key]]);
  const actions=div(root,'tools');
  const switcher=div(root,'circle-pills');
  const body=div(root,'block');
  let serial=0,selectedId=null;
  function field(p,title,value='',type='text'){
    const label=el(p,'label',title);const input=el(label,'input');input.type=type;input.value=value;
    return input;
  }
  function error(p,e){el(p,'p',String(e.message),'mint');}
  function run(b,p,fn){
    b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){error(p,e);}finally{b.disabled=false;}};
  }
  function review(title,info,action,danger=false) {
    const p=modal(title);
    el(p,'pre',info);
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
      const a=document.createElement('a');a.download=url?'League-Invite.png':'League-Challenge.png';a.href=canvas.toDataURL();a.click();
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
    const alias=identity(p);
    const join=btn(p,create?t('Create circle','确认创建'):t('Confirm membership','确认加入'),null,'primary');
    run(join,p,async()=>{
      const name=alias.value.trim(),roomTitle=create?title.value.trim():title;
      if(!accepted.test(name)||!accepted.test(roomTitle))throw Error(t('Use letters, numbers, spaces or . _ -','请使用文字、数字、空格或 . _ -'));
      const key=random(32);
      const payload=create?{title:roomTitle,alias:name,listed:listed.checked}:code?{alias:name,code}:{alias:name};
      if(load()[id])throw Error(t('Already joined','已加入'));
      await request(id,create?'create':'join',key,payload);
      remember(id,{title:roomTitle,key});
      close();render(id);
    });
  }
  function openCreateModal(){
    const p=modal(t('New private circle','新建私人圈子'));
    const title=field(p,t('Name','圈名'));
    title.placeholder=t('e.g. Core AI Team','例如：核心研发小队');
    const listed=field(p,t('List the name and summed scores in Groups after 3 entries','满 3 人后在圈子总榜公开圈名和总量'),'', 'checkbox');
    el(p,'p',t('Only members see individual scores. Listing is fixed at creation.','个人成绩仅成员可见。是否公开汇总在创建时确定。'));
    enroll(p,random(16),null,title,listed,true);
  }
  function openJoinModal(){
    const p=modal(t('Invitation','邀请'));
    const link=field(p,t('Paste link or code','粘贴链接或邀请码'));
    link.placeholder='https://league-api.sailinglabs.ai/join#...';
    const see=btn(p,t('Preview · send code only','预览 · 只发送邀请码'),null,'primary');
    run(see,p,async()=>{
      const parsed=invitation.exec(link.value.trim().split('#').at(-1));
      if(!parsed)throw Error(t('Invalid invitation','无效邀请'));
      const [,id,code]=parsed;
      if(rooms[id])throw Error(t('Already joined','已加入'));
      const info=await request(id,'preview',random(32),{code});
      const join=modal(info.title);
      el(join,'p',info.listed?t('Circle totals are public at three scores.','满三人后公开圈名和总量。'):t('Members only','仅成员可见'));
      el(join,'p',t('Expires ','过期时间 ')+new Date(info.expires).toISOString());
      enroll(join,id,code,info.title,false,false);
    });
  }
  function openLeagueModal(){
    const p=modal(t('Public pseudonymous board','公开化名榜'));
    el(p,'p',t('At 20 entries, anyone can see your alias and rounded total. Separate from anonymous Community.','满 20 份成绩后所有人可看到化名和取整用量，独立于匿名社区榜。'));
    enroll(p,'open',null,'Open League',false,false);
  }
  btn(actions,t('Create circle','创建圈子'),openCreateModal,'primary');
  btn(actions,t('Join by invitation','通过邀请加入'),openJoinModal);
  if(!rooms.open)btn(actions,t('Join Open League','加入公开联赛'),openLeagueModal);
  function score(id,room,info){
    const p=modal(t('Review one score','预览单次投稿'));
    el(p,'b',info.title+' · '+info.alias);
    el(p,'p',id==='open'?t('Public alias and rounded total at 20 entries.','满 20 人公开化名与千位取整总量。'):
      t('Members see your alias and rounded score at 3 entries.','满 3 人后成员可见你的化名和千位取整用量。')+
      (info.listed?t(' Circle totals will be public.',' 本圈汇总将公开。'):''));
    const daily=field(p,id==='open'
      ?t('Publish daily totals with my alias (last 31 recorded days, rounded down to 1K)','公开化名下最近 31 个记录日的每日用量（向下取整到千）')
      :t('Show members my daily totals under my alias (last 31 recorded days, rounded down to 1K)','向成员分享化名下最近 31 个记录日的每日用量（向下取整到千）'),'', 'checkbox');
    const detail=field(p,t('Include model and agent totals for aggregate charts','附带模型和工具分类汇总用于统计'),'', 'checkbox');
    el(p,'p',t('Small groups may reveal individual usage. Updating replaces the previous score for this window. Scores expire in 90 days.','小圈子可能推断个人使用情况。重复提交覆盖本区间成绩，90 天后清理。'));
    const preview=el(p,'pre');
    const breakdown=rows=>Object.fromEntries(rows.filter(x=>x.value>=1000).map(x=>[x.name,Math.floor(x.value/1000)]));
    const payload=()=>({
      ...(daily.checked?{history:Object.fromEntries(stats.days.slice(-31).filter(([,v])=>v>=1000).map(([d,v])=>[d,Math.floor(v/1000)]))}:{}),
      period:r.key,thousands:Math.floor(stats.total/1000),models:detail.checked?breakdown(stats.models):{},agents:detail.checked?breakdown(stats.agents):{}});
    daily.onchange=detail.onchange=()=>preview.textContent=JSON.stringify(payload(),null,2);
    detail.onchange();
    const confirm=btn(p,t('Submit only to this board','仅向本榜提交一次'),null,'primary');
    run(confirm,p,async()=>{
      if(!valid())return;
      await request(id,'score',room.key,payload());close();await open(id);
    });
  }
  function updatePills(){
    for(const pill of switcher.querySelectorAll('button')){
      pill.setAttribute('aria-pressed',pill.dataset.room===selectedId);
    }
  }
  async function open(id){
    const seq=++serial;
    selectedId=id;
    updatePills();
    const room=rooms[id];
    body.replaceChildren();el(body,'p',t('Reading…','读取中…'));
    try{
      const info=await request(id,'board',room.key,null,r.key);
      if(!valid()||seq!==serial)return;
      body.replaceChildren();
      const head=div(body,'circle-head'),headLeft=div(head);
      el(headLeft,'h2',info.title);
      const badges=div(headLeft,'circle-badges');
      el(badges,'span',info.alias,'circle-badge');
      el(badges,'span',info.members+' '+t('members','成员'),'circle-badge');
      el(badges,'span',r.key+' UTC','circle-badge');
      if(info.admin)el(badges,'span',t('Admin','管理员'),'circle-badge admin');
      if(id==='open')el(badges,'span',t('Public','公开'),'circle-badge listed');
      else el(badges,'span',info.listed?t('Listed totals','公开汇总'):t('Members only','仅成员可见'),info.listed?'circle-badge listed':'circle-badge');
      const row=div(head,'tools');
      const publish=btn(row,t('Review my score','预览成绩'),()=>score(id,room,info),'primary');
      publish.disabled=partial || stats.total<1000 || stats.total>1e13;
      const act=(name,action,payload,remove=false)=>btn(row,name,()=>review(name,info.title+' · '+(payload.alias??payload.period??info.alias),async()=>{
        await request(id,action,room.key,payload);if(remove)remember(id,null);
      },true));
      act(t('Withdraw this score','撤回本期成绩'),'withdraw',{period:r.key});
      if(publish.disabled)el(body,'small',t('Read a complete report with at least 1,000 tokens first.','请先读取至少 1,000 Token 的完整报告。'));
      if(info.limited){
        const prog=div(body,'circle-progress');
        const pline=div(prog,'line');
        el(pline,'strong',t('Results unlock at ','公布门槛 ')+info.minimum+t(' scores.',' 份成绩。'));
        el(pline,'small',info.members+' '+t('members','成员'));
        const m=el(prog,'meter');m.max=info.minimum;m.value=Math.min(info.members,info.minimum);
        if(info.admin&&info.roster?.length){
          const chips=div(prog,'chips');
          for(const name of info.roster)el(chips,'span',name,'chip');
        }
      }else{
        const ranked=info.humans.map(x=>({...x,value:x.thousands*1000,mine:x.name===info.alias,open:()=>api.member(x,id)}));
        const mine=ranked.find(x=>x.mine);
        if(mine){
          const place=1+ranked.filter(x=>x.value>mine.value).length;
          btn(row,t('Challenge card','挑战卡'),()=>card(id==='open'?'Open League':t('Private circle','私人圈子'),null,place+'/'+ranked.length));
        }
        const sub=div(body,'tools subtabs');
        const list=div(body);
        const modes=[['humans',t('Members','成员')],['models',t('Models','模型')],['agents',t('Agents','工具')]];
        const drawList=k=>{
          [...sub.children].forEach((b,i)=>b.setAttribute('aria-pressed',modes[i][0]===k));
          list.replaceChildren();
          const entries=k==='humans'?ranked:info[k].map(x=>({...x,value:x.thousands*1000}));
          if(!entries.length){el(list,'p',t('No optional breakdowns yet.','尚无分类汇总。'));return;}
          if(standings)standings(list,entries,t,k,{},entries);
          else table(list,entries,t);
        };
        for(const [k,label] of modes)btn(sub,label,()=>drawList(k));
        drawList('humans');
      }
      if(info.admin){
        const activeInvite=info.expires>Date.now()?info.remaining:0;
        if(room.inviteUrl&&activeInvite>0){
          const bar=div(body,'circle-invite-bar');
          el(bar,'code',room.inviteUrl);
          const copyBtn=btn(bar,t('Copy link','复制链接'));
          run(copyBtn,body,async()=>{await navigator.clipboard.writeText(room.inviteUrl);copyBtn.textContent=t('Copied','已复制');});
          btn(bar,t('Invite QR card','邀请二维码卡'),()=>card(info.title,room.inviteUrl));
        }
        const line=div(body,'tools');
        el(body,'small',t('Active invitation uses left · ','邀请剩余次数 · ')+activeInvite);
        btn(line,t('New invitation','创建新邀请'),()=>{
          const p=modal(t('Replace previous link','替换原有链接'));
          const days=field(p,t('Days (1–30)','有效天数（1–30）'),'7','number');
          const uses=field(p,t('Uses (1–500)','次数（1–500）'),'10','number');
          const create=btn(p,t('Generate','生成'),null,'primary');
          run(create,p,async()=>{
            const code=random(32);
            await request(id,'invite',room.key,{code,days:+days.value,uses:+uses.value});
            const url=base+'/join#'+id+'.'+code;
            remember(id,{...room,inviteUrl:url});
            rooms=load();
            card(info.title,url);await open(id);
          });
        },'primary');
        if(activeInvite>0){
          btn(line,t('Revoke invitation','撤销邀请'),()=>review(t('Revoke invitation','撤销邀请'),info.title,async()=>{
            await request(id,'revoke',room.key,{});
            const latest=load()[id];
            if(latest){delete latest.inviteUrl;remember(id,latest);}
          },true),'danger');
        }
        const others=info.roster.filter(a=>a!==info.alias);
        if(others.length){
          const who=select(line,others.map(x=>[x,x]),others[0],()=>{});
          btn(line,t('Remove member','移除成员'),()=>review(t('Remove member & scores?','删除成员和成绩？'),who.value,()=>request(id,'remove',room.key,{alias:who.value}),true),'danger');
        }
        act(t('Dissolve circle & delete scores','解散圈子并删除成绩'),'dissolve',{},true);
      }else act(t('Leave & delete my scores','退出并删除我的成绩'),'leave',{},true);
    }catch(e){
      if(seq!==serial)return;
      body.replaceChildren();error(body,e);
      btn(body,t('Forget local key','忘记本地密钥'),()=>review(t('Lose access? This does not delete remote scores.','确认放弃访问？不会删除远端成绩。'),room.title,()=>remember(id,null),true),'danger');
    }
  }
  for(const [id,room] of roomEntries){
    const pill=btn(switcher,'',()=>open(id),'circle-pill');
    pill.dataset.room=id;
    el(pill,'span',room.title);
    el(pill,'small',id==='open'?t('Public','公开'):t('Private','私密'));
  }
  if(!roomEntries.length)switcher.hidden=true;
  if(api.restore && Object.hasOwn(rooms,api.restore))return open(api.restore);
  if(roomEntries.length)return open(roomEntries[0][0]);
  body.replaceChildren();
  const launch=div(body,'circle-launch-grid');
  const c1=div(launch,'circle-launch-card');
  const c1Top=div(c1);
  el(c1Top,'h3',t('Create a private circle','创建私人圈子'));
  el(c1Top,'p',t('Start an invite-only leaderboard for your team or friends. Individual scores unlock at 3 entries.','为团队或好友建立邀请制榜单，满 3 份成绩后解锁排名。'));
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
  el(body,'small',t('Choose a board to view. Membership, scores and optional breakdowns are independent of the anonymous community. Leave before clearing app storage.','点选圈名查看。成员身份、成绩和可选分类独立于匿名社区。清除本机存储前请先退出。'));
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
