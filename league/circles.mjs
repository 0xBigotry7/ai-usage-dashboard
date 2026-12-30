import { day, sources, modelBucket, label } from '../collector/league/stats.mjs';
import { blockedWords, refuses } from './names.mjs';

// No tool that is counted here is older than this.
const earliest = '2020-01-01';
const validDay = d => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && day(Date.parse(d))===d && d>=earliest;
// One period has one key: a single day is never also written as a range.
export function validRange(key, now) {
  if (typeof key!=='string') return false;
  if (key==='all') return true;
  if (/^\d{4}-\d\d$/.test(key)) return validDay(key+'-01') && key<=day(now).slice(0,7);
  const [start,end,...extra]=key.split('..');
  if (end===undefined) return validDay(start) && start<=day(now);
  return !extra.length && validDay(start) && validDay(end) && start<end && end<=day(now);
}
// Ninety daily boards before they expire, their months and a few ranges of one's own.
const windows = 120;
const page = 5000;
const circleMinimum = 2;
const legacyMinimum = 3;
const publicMinimum = 20;
const exact = (o,keys)=>!!o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).sort().join(',')===keys;
// The page sends a name in the form it is kept in.
const named = s=>s===label(s);
const token = s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const between = (x,max)=>Number.isSafeInteger(x) && x>0 && x<=max;
// A browser may name the character set after the type.
export const sendsJson = req=>/^application\/json\s*(;|$)/i.test(req.headers.get('Content-Type') ?? '');
// Enforces a strict streaming UTF-8 byte cap in addition to Content-Length so
// chunked or mismatched bodies cannot OOM the Worker.
export async function readJsonBody(req,maxBytes) {
  if(!sendsJson(req)) return {ok:false};
  const rawLength=req.headers.get('Content-Length');
  if(rawLength!==null && (!/^\d+$/.test(rawLength) || !between(Number(rawLength),maxBytes))) {
    await req.body?.cancel?.().catch(()=>{});
    return {ok:false};
  }
  let text;
  if(req.body && typeof req.body.getReader==='function') {
    const reader=req.body.getReader();
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let total=0;
    let out='';
    try {
      while(true) {
        const {done,value}=await reader.read();
        if(done) break;
        const bytes=value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
        total+=bytes.byteLength;
        if(total>maxBytes) {
          await reader.cancel().catch(()=>{});
          return {ok:false};
        }
        out+=decoder.decode(bytes,{stream:true});
      }
      out+=decoder.decode();
    } catch {
      await reader.cancel().catch(()=>{});
      return {ok:false};
    }
    if(total===0) return {ok:false};
    text=out;
  } else {
    try { text=await req.text(); } catch { return {ok:false}; }
    const byteLength=new TextEncoder().encode(text).byteLength;
    if(byteLength===0 || byteLength>maxBytes) return {ok:false};
  }
  try { return {ok:true,value:JSON.parse(text)}; } catch { return {ok:false}; }
}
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

// Only today's and this month's counters use this route. In particular, never
// accept arbitrary ranges, a history, model splits or a lower privacy minimum.
function validLive(body,today,month) {
  if (!exact(body,'scores') || !Array.isArray(body.scores) || !between(body.scores.length,2)) return false;
  // Each batch uses one scale. A completed local scan can legitimately
  // contain no usage today, even if the member has used tokens this month.
  const precise=exact(body.scores[0],'period,tokens');
  const totals=new Map();
  for(const score of body.scores){
    if(!exact(score,precise?'period,tokens':'period,thousands') ||
       (score.period!==today && score.period!==month) || totals.has(score.period)) return false;
    if(precise ? !Number.isSafeInteger(score.tokens) || score.tokens<0 || score.tokens>1e13
               : !between(score.thousands,1e10)) return false;
    totals.set(score.period,precise?score.tokens:score.thousands);
  }
  return totals.size===1 || totals.get(month)>=totals.get(today);
}

// Old scores are in whole thousands. The original D1 column requires a
// positive integer, so it is only a storage placeholder below 1,000 tokens.
// Compare in tokens throughout and never expose that placeholder.
const storedTokens = prefix =>
  `COALESCE(json_extract(${prefix}dimensions,'$.tokens'),${prefix}thousands*1000)`;
const privateLive = {live:true,exactTotals:true};

// One D1 transaction keeps retries, delayed reports and concurrent manual
// submissions from clobbering one another. Never convert a reviewed score.
async function saveLive(db,room,owner,scores,now,today,month) {
  const statements=[
    db.prepare(`DELETE FROM league_results WHERE room=? AND member=?
      AND period<? AND period<>? AND json_extract(dimensions,'$.live')=1`).bind(room,owner,today,month)
  ];
  // Write the month first so a growing day may pass the previous month total.
  for(const period of [month,today]){
    const score=scores.find(item=>item.period===period);
    if(!score) continue;
    const monthly=period===month;
    const tokens=score.tokens ?? score.thousands*1000;
    const thousands=Math.max(1,Math.floor(tokens/1000));
    const dimensions=JSON.stringify({models:{},agents:{},minimum:circleMinimum,live:true,tokens:score.tokens});
    statements.push(db.prepare(`INSERT INTO league_results(room,member,period,thousands,dimensions,updated)
      SELECT ?1,?2,?3,?4,?5,?6
      WHERE (SELECT COUNT(*) FROM league_results WHERE room=?1 AND member=?2 AND period<>?3)<${windows}
        AND NOT EXISTS (SELECT 1 FROM league_results WHERE room=?1 AND member=?2
          AND period=?7 AND json_extract(dimensions,'$.live')=1 AND ${storedTokens('')} ${monthly?'>':'<'} ?8)
      ON CONFLICT(room,member,period) DO UPDATE
      SET thousands=excluded.thousands, dimensions=excluded.dimensions, updated=excluded.updated
      WHERE json_extract(league_results.dimensions,'$.live')=1
        AND (?8>${storedTokens('league_results.')} OR
          (?8=${storedTokens('league_results.')} AND json_extract(league_results.dimensions,'$.tokens') IS NULL
            AND json_extract(excluded.dimensions,'$.tokens') IS NOT NULL))`)
      .bind(room,owner,period,thousands,dimensions,now,monthly?today:month,tokens));
  }
  statements.push(db.prepare(`SELECT period,${storedTokens('')} AS tokens,json_extract(dimensions,'$.live') AS live
    FROM league_results WHERE room=? AND member=? AND period IN (?,?)`).bind(room,owner,today,month));
  const rows=(await db.batch(statements)).at(-1).results;
  const accepted=[],skipped=[],manual=[];
  for(const score of scores){
    const row=rows.find(item=>item.period===score.period);
    if(row && !row.live) manual.push(score.period);
    (row?.live && row.tokens===(score.tokens ?? score.thousands*1000) ? accepted : skipped).push(score.period);
  }
  return {ok:true,accepted,skipped,manual};
}

// A cell with fewer contributors would be one member's own split.
function aggregate(rows,key,least) {
  const map = new Map();
  for(const r of rows) for(const [name,value] of Object.entries(r.dimensions[key])) {
    const entry=map.get(name) ?? {name,users:0,thousands:0};
    entry.users++;
    entry.thousands+=value;
    map.set(name,entry);
  }
  return [...map.values()].filter(x=>x.users>=least).sort((a,b)=>b.thousands-a.thousands);
}

// No credentials or invite secrets in request URLs. A client generates a distinct key per circle.
export async function circles({req,url,db,reply,owner,hash,now}) {
  const [, , ,room,action,extra] = url.pathname.split('/');
  if (extra!==undefined || !/^(open|[a-f0-9]{32})$/.test(room ?? '')) return reply({error:'Not found'},404);
  const pub=room==='open';
  const today=day(now),month=today.slice(0,7);
  const q=(sql,...args)=>db.prepare(sql).bind(...args);
  const answer=(error,status=400)=>reply({error},status);
  const allowed=async(...names)=>{const words=await blockedWords(db,now);return !names.some(name=>refuses(name,words));};
  const member=async()=>owner && await q('SELECT r.title,r.owner,r.listed,r.remaining,r.expires,m.alias FROM league_rooms r JOIN league_members m ON r.id=m.room WHERE r.id=? AND m.member=?',room,owner).first();
  if (req.method==='GET' && action==='board') {
    const period=url.searchParams.get('period');
    if (!validRange(period,now)) return answer('Invalid UTC period');
    // Automatic counters must never turn into a queryable series of old days.
    // Hide expired rows immediately, even for clients that never report again.
    const visible=period===today || period===month ? '' : " AND json_extract(s.dimensions,'$.live') IS NOT 1";
    const parsed=({alias,thousands,dimensions:json})=>{
      const dimensions=JSON.parse(json);
      const tokens=!pub && dimensions.live ? dimensions.tokens : undefined;
      return {alias,dimensions,thousands:tokens===undefined?thousands:Math.floor(tokens/1000),tokens};
    };
    const info={};
    let me,size,rows,scores;
    if(pub){
      me=await member();
      const roster=await q('SELECT COUNT(*) AS n FROM league_members WHERE room=?',room).first();
      Object.assign(info,{title:'Open League',alias:me?.alias,listed:!!me?.listed,admin:false,members:roster.n,minimum:publicMinimum});
      // Public listings only sum whole thousands per participant. Small
      // private remainders must never be combined into an extra thousand.
      info.groups=(await q(`SELECT r.title AS name,COUNT(*) AS users,
          SUM(CAST(${storedTokens('s.')}/1000 AS INTEGER)) AS thousands
        FROM league_results s JOIN league_rooms r ON r.id=s.room WHERE r.listed=1 AND s.period=?${visible}
        GROUP BY r.id HAVING COUNT(*)>=3 ORDER BY thousands DESC LIMIT 100`,period).all()).results;
      scores='SELECT m.alias,s.thousands,s.dimensions FROM league_results s JOIN league_members m ON m.room=s.room AND m.member=s.member WHERE s.room=? AND s.period=?';
      size=(await q('SELECT COUNT(*) AS n FROM league_results WHERE room=? AND period=?',room,period).first()).n;
      rows=size>=publicMinimum ? (await q(scores+' ORDER BY s.thousands DESC,m.alias LIMIT '+page,room,period).all()).results.map(parsed) : [];
    }else{
      if(!owner)return answer('Members only',403);
      // One snapshot for access, roster and scores. The inner join denies
      // removed viewers, the left join still counts members without a score.
      const roster=(await q(`SELECT r.title,r.listed,r.owner=?1 AS admin,r.remaining,r.expires,
          viewer.alias AS mine,m.alias,m.joined,s.thousands,s.dimensions
        FROM league_rooms r
        JOIN league_members viewer ON viewer.room=r.id AND viewer.member=?1
        JOIN league_members m ON m.room=r.id
        LEFT JOIN league_results s ON s.room=m.room AND s.member=m.member AND s.period=?2${visible}
        WHERE r.id=?3 ORDER BY m.alias`,owner,period,room).all()).results;
      if(!roster.length)return answer('Members only',403);
      const {title,listed,admin,mine,remaining,expires}=roster[0];
      me={alias:mine};
      Object.assign(info,{title,alias:mine,listed:!!listed,admin:!!admin,members:roster.length});
      // The (room,alias) index supplies the tie order without a temporary
      // sort of up to 500 members. Only submitted scores need ranking.
      const total=row=>row.tokens??row.thousands*1000;
      rows=roster.filter(row=>row.dimensions!==null).map(parsed).sort((a,b)=>total(b)-total(a));
      if(admin)Object.assign(info,{remaining,expires,roster:roster.sort((a,b)=>a.joined-b.joined).map(x=>x.alias)});
      size=rows.length;
      Object.assign(info,privateLive);
      info.scoreMinimum=circleMinimum;
      // Old submissions promised a three-score audience threshold. Only a
      // replacement reviewed under the new rule can lower it for that score.
      info.minimum=rows.every(row=>row.dimensions.minimum===circleMinimum) ? circleMinimum : legacyMinimum;
    }
    if(rows.length<info.minimum){
      const own=pub && me ? await q(scores+' AND s.member=?',room,period,owner).first()
        : rows.find(row=>row.alias===me?.alias);
      return reply({...info,limited:true,size,...(me ? {thousands:own?.thousands??null} : {}),
        ...(own?.tokens!==undefined ? {tokens:own.tokens} : {})});
    }
    const entry=({alias,thousands,tokens,dimensions:{history}})=>({name:alias,thousands,
      ...(tokens!==undefined ? {tokens} : {}),...(history ? {history} : {})});
    const humans=rows.map(entry);
    // A longer board shows its top, and a member below it still finds the own row.
    if(pub && me && size>page && !rows.some(x=>x.alias===me.alias)) {
      const own=await q(scores+' AND s.member=?',room,period,owner).first();
      if(own) humans.push({...entry(parsed(own)),place:1+(await q('SELECT COUNT(*) AS n FROM league_results WHERE room=? AND period=? AND thousands>?',room,period,own.thousands).first()).n});
    }
    return reply({...info,size,humans,models:aggregate(rows,'models',pub?5:3),agents:aggregate(rows,'agents',pub?5:3)});
  }
  if (req.method==='GET') return answer('Unknown action',404);
  if (req.method!=='PUT') return reply({error:'Method not allowed'},405,{Allow:'GET, PUT'});
  if (!owner) return answer('Key required',401);
  const parsed=await readJsonBody(req,8192);
  if(!parsed.ok) return answer('Invalid payload');
  const body=parsed.value;
  if(!body || typeof body!=='object') return answer('Invalid request');
  if(action==='create') {
    if(pub || !exact(body,'alias,listed,title') || !named(body.title) || !named(body.alias) || typeof body.listed!=='boolean')
      return answer('Invalid circle name, nickname or listing');
    const held=await q('SELECT owner FROM league_rooms WHERE id=?',room).first();
    if(held && held.owner!==owner) return answer('Circle id already in use',409);
    if(!held && !await allowed(body.title,body.alias)) return answer('Name not allowed',422);
    // A page that lost the answer asks again with the same key.
    if(!held) await db.batch([
      q('INSERT INTO league_rooms(id,title,owner,listed,created) VALUES(?,?,?,?,?)',room,body.title,owner,Number(body.listed),now),
      q('INSERT INTO league_members VALUES(?,?,?,?)',room,owner,body.alias,now)
    ]);
    return reply({ok:true,...privateLive});
  }
  if(action==='preview') {
    if(pub || !exact(body,'code') || !token(body.code)) return answer('Invalid invitation');
    const info=await q('SELECT title,listed,expires FROM league_rooms WHERE id=? AND invite=? AND remaining>0 AND expires>?',room,await hash(body.code),now).first();
    return info?reply({...info,listed:!!info.listed}):answer('Expired or invalid invitation',404);
  }
  if(action==='join') {
    if(!named(body.alias) || !exact(body,pub?'alias':'alias,code') || !(pub || token(body.code))) return answer('Invalid nickname or invitation');
    const joinedReply=pub ? {ok:true} : {ok:true,...privateLive};
    if(await member()) return reply(joinedReply);
    if(!await allowed(body.alias)) return answer('Name not allowed',422);
    const args=[owner,body.alias,now,room];
    if(!pub) args.push(await hash(body.code),now);
    // D1 counts the write of the league_claim trigger in meta.changes, so ask for the new row itself.
    const joined=await q('INSERT INTO league_members(room,member,alias,joined) SELECT id,?,?,? FROM league_rooms WHERE id=?'+
      (pub?'':' AND invite=? AND remaining>0 AND expires>? AND (SELECT COUNT(*) FROM league_members WHERE room=id)<500')+
      ' RETURNING 1 AS ok',...args).first();
    return joined?reply(joinedReply):answer('Expired or full',409);
  }
  const me=await member();
  if(!me) return answer('Members only',403);
  if(action==='live'){
    if(pub) return answer('Private circles only',403);
    if(!validLive(body,today,month)) return answer('Invalid live totals',400);
    return reply(await saveLive(db,room,owner,body.scores,now,today,month));
  }
  if(action==='score') {
    // Keep the shared score validator strict for Open League and cloud sync.
    const {minimum,...entry}=body;
    if((minimum!==undefined && (pub || minimum!==circleMinimum)) || !validEntry(entry,now)) return answer('Invalid score');
    const kept=await q('INSERT INTO league_results SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT COUNT(*) FROM league_results WHERE room=?1 AND member=?2 AND period<>?3)<'+windows+
      ' ON CONFLICT(room,member,period) DO UPDATE SET thousands=excluded.thousands,dimensions=excluded.dimensions,updated=excluded.updated RETURNING 1 AS ok',
      room,owner,entry.period,entry.thousands,JSON.stringify({models:entry.models,agents:entry.agents,history:entry.history,minimum}),now).first();
    if(!kept) return answer('Too many periods. Withdraw one first.',409);
  } else if(action==='withdraw') {
    if(!exact(body,'period') || !validRange(body.period,now)) return answer('Invalid UTC period');
    await q('DELETE FROM league_results WHERE room=? AND member=? AND period=?',room,owner,body.period).run();
  } else if(action==='leave') {
    if(me.owner===owner) return answer('The owner dissolves the circle instead',403);
    if(!exact(body,'')) return answer('Invalid request');
    await q('DELETE FROM league_members WHERE room=? AND member=?',room,owner).run();
  } else if(['invite','revoke','remove','dissolve'].includes(action)) {
    if(pub || me.owner!==owner) return answer('Owner only',403);
    const revoke=q('UPDATE league_rooms SET invite=NULL,remaining=0,expires=0 WHERE id=? AND owner=?',room,owner);
    if(action==='invite') {
      if(!exact(body,'code,days,uses') || !token(body.code) || !between(body.days,30) || !between(body.uses,500)) return answer('Invalid invitation');
      await q('UPDATE league_rooms SET invite=?,remaining=?,expires=? WHERE id=? AND owner=?',await hash(body.code),body.uses,now+body.days*86400000,room,owner).run();
    } else if(action==='remove') {
      // Any alias on the roster can be removed, also one that today's rule for names would refuse.
      if(!exact(body,'alias') || typeof body.alias!=='string') return answer('Invalid request');
      // The removed member may still hold the invitation, and could join again with it.
      await db.batch([q('DELETE FROM league_members WHERE room=? AND alias=? AND member<>?',room,body.alias,owner),revoke]);
    } else {
      if(!exact(body,'')) return answer('Invalid request');
      await (action==='revoke' ? revoke : q('DELETE FROM league_rooms WHERE id=? AND owner=?',room,owner)).run();
    }
  } else return answer('Unknown action',404);
  return reply({ok:true});
}
