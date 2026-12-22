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
  const {root,btn,el,div,select,modal,close,t,hero,table,r,stats,partial,render,valid}=api;
  let rooms;
  try{rooms=load();}catch{el(root,'p',t('Local storage required for membership keys.','成员密钥需要本机存储。'));return;}
  hero(t('Circles   /   invitation only','圈子   /   邀请制'),t('Your circles','我的圈子'),
    t('Every board has its own key. Joining does not share a score.','每个榜使用独立随机凭据。加入不会发送成绩。'),
    [[t('Private circles','私人圈子'),Object.keys(rooms).filter(k=>k!=='open').length],[t('UTC period','UTC 周期'),r.key]]);
  const actions=div(root,'tools'),body=div(root,'block');
  let serial=0;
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
      close();render();
    });
  }
  btn(actions,t('Create circle','创建圈子'),()=>{
    const p=modal(t('New private circle','新建私人圈子'));
    const title=field(p,t('Name','圈名'));
    const listed=field(p,t('List the name and summed scores in Groups after 3 entries','满 3 人后在圈子总榜公开圈名和总量'),'', 'checkbox');
    el(p,'p',t('Only members see individual scores. Listing is fixed at creation.','个人成绩仅成员可见。是否公开汇总在创建时确定。'));
    enroll(p,random(16),null,title,listed,true);
  },'primary');
  btn(actions,t('Join by invitation','通过邀请加入'),()=>{
    const p=modal(t('Invitation','邀请'));
    const link=field(p,t('Paste link or code','粘贴链接或邀请码'));
    const see=btn(p,t('Preview · send code only','预览 · 只发送邀请码'));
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
  });
  if(!rooms.open)btn(actions,t('Join Open League','加入公开联赛'),()=>{
    const p=modal(t('Public pseudonymous board','公开化名榜'));
    el(p,'p',t('At 20 entries, anyone can see your alias and rounded total. Separate from anonymous Community.','满 20 份成绩后所有人可看到化名和取整用量，独立于匿名社区榜。'));
    enroll(p,'open',null,'Open League',false,false);
  });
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
  async function open(id){
    const seq=++serial;
    const room=rooms[id];
    body.replaceChildren();el(body,'p',t('Reading…','读取中…'));
    try{
      const info=await request(id,'board',room.key,null,r.key);
      if(!valid()||seq!==serial)return;
      body.replaceChildren();
      el(body,'h2',info.title);
      el(body,'p',info.alias+' · '+info.members+' '+t('members','成员')+' · '+r.key+' UTC');
      const row=div(body,'tools');
      const publish=btn(row,t('Review my score','预览成绩'),()=>score(id,room,info),'primary');
      publish.disabled=partial || stats.total<1000 || stats.total>1e13;
      if(publish.disabled)el(body,'p',t('Read a complete report with at least 1,000 tokens first.','请先读取至少 1,000 Token 的完整报告。'));
      const act=(name,action,payload,remove=false)=>btn(row,name,()=>review(name,info.title+' · '+(payload.alias??payload.period??info.alias),async()=>{
        await request(id,action,room.key,payload);if(remove)remember(id,null);
      },true));
      act(t('Withdraw this score','撤回本期成绩'),'withdraw',{period:r.key});
      if(info.limited)el(body,'p',t('Results unlock at ','公布门槛 ')+info.minimum+t(' scores.',' 份成绩。'));
      else{
        const ranked=info.humans.map(x=>({...x,value:x.thousands*1000,mine:x.name===info.alias,open:()=>api.member(x,id)}));
        const mine=ranked.find(x=>x.mine);
        if(mine){
          const place=1+ranked.filter(x=>x.value>mine.value).length;
          btn(row,t('Challenge card','挑战卡'),()=>card(id==='open'?'Open League':t('Private circle','私人圈子'),null,place+'/'+ranked.length));
        }
        const list=div(body);
        select(row,[['humans',t('Members','成员')],['models',t('Models','模型')],['agents',t('Agents','工具')]],'humans',k=>{
          list.replaceChildren();
          const entries=k==='humans'?ranked:info[k].map(x=>({...x,value:x.thousands*1000}));
          if(!entries.length)el(list,'p',t('No optional breakdowns yet.','尚无分类汇总。'));
          table(list,entries,t);
        });
        table(list,ranked,t);
      }
      if(info.admin){
        const line=div(body,'tools');
        el(body,'small',t('Active invitation uses left · ','邀请剩余次数 · ')+(info.expires>Date.now()?info.remaining:0));
        btn(line,t('New invitation','创建新邀请'),()=>{
          const p=modal(t('Replace previous link','替换原有链接'));
          const days=field(p,t('Days (1–30)','有效天数（1–30）'),'7','number');
          const uses=field(p,t('Uses (1–500)','次数（1–500）'),'10','number');
          const create=btn(p,t('Generate','生成'));
          run(create,p,async()=>{
            const code=random(32);
            await request(id,'invite',room.key,{code,days:+days.value,uses:+uses.value});
            card(info.title,base+'/join#'+id+'.'+code);await open(id);
          });
        });
        act(t('Revoke invitation','撤销邀请'),'revoke',{});
        const others=info.roster.filter(a=>a!==info.alias);
        if(others.length){
          const who=select(line,others.map(x=>[x,x]),others[0],()=>{});
          btn(line,t('Remove member','移除成员'),()=>review(t('Remove member & scores?','删除成员和成绩？'),who.value,()=>request(id,'remove',room.key,{alias:who.value}),true));
        }
        act(t('Dissolve circle & delete scores','解散圈子并删除成绩'),'dissolve',{},true);
      }else act(t('Leave & delete my scores','退出并删除我的成绩'),'leave',{},true);
    }catch(e){
      if(seq!==serial)return;
      body.replaceChildren();error(body,e);
      btn(body,t('Forget local key','忘记本地密钥'),()=>review(t('Lose access? This does not delete remote scores.','确认放弃访问？不会删除远端成绩。'),room.title,()=>remember(id,null),true));
    }
  }
  const list=div(root,'tools');root.insertBefore(list,body);
  for(const [id,room] of Object.entries(rooms))btn(list,room.title,()=>open(id));
  if(api.restore && Object.hasOwn(rooms,api.restore))return open(api.restore);
  el(body,'p',t('Choose a board to view. Membership, scores and optional breakdowns are independent of the anonymous community. Leave before clearing app storage.','点选圈名查看。成员身份、成绩和可选分类独立于匿名社区。清除本机存储前请先退出。'));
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
