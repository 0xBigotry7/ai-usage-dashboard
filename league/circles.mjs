import { day, sources, modelBucket } from '../collector/league/stats.mjs';

const validDay = d => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && day(Date.parse(d))===d;
export function validRange(key, now) {
  if (typeof key!=='string') return false;
  if (key==='all') return true;
  if (/^\d{4}-\d\d$/.test(key)) return validDay(key+'-01') && key<=day(now).slice(0,7);
  const [start,end=start,...extra]=key.split('..');
  return !extra.length && validDay(start) && validDay(end) && start<=end && end<=day(now);
}
const exact = (o,keys)=>!!o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).sort().join(',')===keys;
const label = s=>typeof s==='string' && /^[\p{L}\p{N}][\p{L}\p{N} _.\-]{0,23}$/u.test(s) && s===s.trim();
const token = s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const between = (x,max)=>Number.isSafeInteger(x) && x>0 && x<=max;
function split(value,max,accept) {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length<=40 && Object.entries(value).every(([k,v])=>accept(k) && between(v,max)) &&
    Object.values(value).reduce((a,b)=>a+b,0)<=max;
}
export function validEntry(body,now) {
  const history=exact(body,'agents,history,models,period,thousands');
  if(!(history || exact(body,'agents,models,period,thousands')) || !validRange(body.period,now)) return false;
  const [from,to]=body.period.split('..');
  return (!history || (split(body.history,body.thousands,d=>validDay(d) && d<=day(now) &&
    (body.period==='all' || (to ? d>=from && d<=to : d.startsWith(from)))) &&
    Object.keys(body.history).length<=31)) &&
    between(body.thousands,1e10) && split(body.models,body.thousands,k=>k.length<60 && modelBucket(k)===k) &&
    split(body.agents,body.thousands,k=>Object.hasOwn(sources,k));
}
function aggregate(rows,key) {
  const map = new Map();
  for(const r of rows) for(const [name,value] of Object.entries(JSON.parse(r.dimensions)[key])) {
    const entry=map.get(name) ?? {name,users:0,thousands:0};
    entry.users++;
    entry.thousands+=value;
    map.set(name,entry);
  }
  return [...map.values()].sort((a,b)=>b.thousands-a.thousands);
}

// No credentials or invite secrets in request URLs. A client generates a distinct key per circle.
export async function circles({req,url,db,reply,owner,hash,now}) {
  const [, , ,room,action,extra] = url.pathname.split('/');
  if (extra!==undefined || !/^(open|[a-f0-9]{32})$/.test(room ?? '')) return reply({},404);
  const pub=room==='open';
  const q=(sql,...args)=>db.prepare(sql).bind(...args);
  const answer=(error,status=400)=>reply({error},status);
  const member=async()=>owner && await q('SELECT r.title,r.owner,r.listed,r.remaining,r.expires,m.alias FROM league_rooms r JOIN league_members m ON r.id=m.room WHERE r.id=? AND m.member=?',room,owner).first();
  if (req.method==='GET' && action==='board') {
    const period=url.searchParams.get('period');
    if (!validRange(period,now)) return answer('Invalid UTC period');
    const me=await member();
    if (!pub && !me) return answer('Members only',403);
    const min=pub?20:3;
    const roster=await q('SELECT COUNT(*) AS n FROM league_members WHERE room=?',room).first();
    const info={title:pub?'Open League':me.title,alias:me?.alias,listed:!!me?.listed,
      minimum:min,admin:me?.owner===owner && !!owner,members:roster.n};
    if(info.admin) {
      info.remaining=me.remaining;
      info.expires=me.expires;
      info.roster=(await q('SELECT alias FROM league_members WHERE room=? ORDER BY joined',room).all()).results.map(x=>x.alias);
    }
    if(pub) info.groups=(await q('SELECT r.title AS name,COUNT(*) AS users,SUM(s.thousands) AS thousands FROM league_results s JOIN league_rooms r ON r.id=s.room WHERE r.listed=1 AND s.period=? GROUP BY r.id HAVING COUNT(*)>=3 ORDER BY thousands DESC LIMIT 100',period).all()).results;
    const rows=(await q('SELECT m.alias,s.thousands,s.dimensions FROM league_results s JOIN league_members m ON m.room=s.room AND m.member=s.member WHERE s.room=? AND s.period=? ORDER BY s.thousands DESC,m.alias LIMIT 5001',room,period).all()).results;
    if(rows.length>5000) return answer('Board capacity reached',503);
    if(rows.length<min) return reply({...info,limited:true});
    return reply({...info,humans:rows.map(({alias,thousands,dimensions})=>({name:alias,thousands,...(JSON.parse(dimensions).history ? {history:JSON.parse(dimensions).history} : {})})),
      models:aggregate(rows,'models'),agents:aggregate(rows,'agents')});
  }
  if (req.method!=='PUT' || !owner) return answer('Key required',401);
  if(req.headers.get('Content-Type')!=='application/json' ||
    !between(Number(req.headers.get('Content-Length')),8192)) return answer('Invalid payload');
  const body=await req.json();
  if(!body || typeof body!=='object') return answer('Invalid request');
  if(!pub && action==='create' && exact(body,'alias,listed,title') &&
    label(body.title) && label(body.alias) && typeof body.listed==='boolean') {
    await db.batch([
      q('INSERT INTO league_rooms(id,title,owner,listed,created) VALUES(?,?,?,?,?)',room,body.title,owner,Number(body.listed),now),
      q('INSERT INTO league_members VALUES(?,?,?,?)',room,owner,body.alias,now)
    ]);
    return reply({ok:true});
  }
  if(action==='preview' && !pub && exact(body,'code') && token(body.code)) {
    const info=await q('SELECT title,listed,expires FROM league_rooms WHERE id=? AND invite=? AND remaining>0 AND expires>?',room,await hash(body.code),now).first();
    return info?reply(info):answer('Expired or invalid invitation',404);
  }
  if(action==='join' && label(body.alias) && exact(body,pub?'alias':'alias,code') && (pub || token(body.code))) {
    const args=[owner,body.alias,now,room];
    if(!pub) args.push(await hash(body.code),now);
    const result=await q('INSERT INTO league_members(room,member,alias,joined) SELECT id,?,?,? FROM league_rooms WHERE id=?'+
      (pub?'':' AND invite=? AND remaining>0 AND expires>? AND (SELECT COUNT(*) FROM league_members WHERE room=id)<500'),...args).run();
    return result.meta.changes===1?reply({ok:true}):answer('Expired or full',409);
  }
  const me=await member();
  if(!me) return answer('Members only',403);
  if(action==='score' && validEntry(body,now)) {
    await q('INSERT INTO league_results VALUES(?,?,?,?,?,?) ON CONFLICT(room,member,period) DO UPDATE SET thousands=excluded.thousands,dimensions=excluded.dimensions,updated=excluded.updated',
      room,owner,body.period,body.thousands,JSON.stringify({models:body.models,agents:body.agents,history:body.history}),now).run();
  } else if(action==='withdraw' && exact(body,'period') && validRange(body.period,now)) {
    await q('DELETE FROM league_results WHERE room=? AND member=? AND period=?',room,owner,body.period).run();
  } else if(action==='leave' && me.owner!==owner && exact(body,'')) {
    await q('DELETE FROM league_members WHERE room=? AND member=?',room,owner).run();
  } else if(!pub && me.owner===owner) {
    if(action==='invite' && exact(body,'code,days,uses') && token(body.code) && between(body.days,30) && between(body.uses,500)) {
      await q('UPDATE league_rooms SET invite=?,remaining=?,expires=? WHERE id=? AND owner=?',await hash(body.code),body.uses,now+body.days*86400000,room,owner).run();
    } else if(action==='revoke' && exact(body,'')) {
      await q('UPDATE league_rooms SET invite=NULL,remaining=0,expires=0 WHERE id=? AND owner=?',room,owner).run();
    } else if(action==='remove' && exact(body,'alias') && label(body.alias)) {
      await q('DELETE FROM league_members WHERE room=? AND alias=? AND member<>?',room,body.alias,owner).run();
    } else if(action==='dissolve' && exact(body,'')) {
      await q('DELETE FROM league_rooms WHERE id=? AND owner=?',room,owner).run();
    } else return answer('Invalid action');
  } else return answer('Invalid action or insufficient role',403);
  return reply({ok:true});
}
