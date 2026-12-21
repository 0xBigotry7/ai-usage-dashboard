import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../league/worker.mjs';
import {rangeFor,countRows} from '../collector/league/atlas/atlas.mjs';
import {validRange,validEntry} from '../league/circles.mjs';

test('UTC periods distinguish calendar and rolling weeks, leap days, incomplete coverage and exact bounds',()=>{
  const now=Date.parse('2024-03-04T23:59:59Z');
  assert.equal(rangeFor('week',now).start,'2024-03-04');
  assert.equal(rangeFor('seven',now).start,'2024-02-27');
  assert.equal(rangeFor('previous',now).end,'2024-02-29');
  assert.equal(rangeFor('lastWeek',now).end,'2024-03-03');
  assert.equal(rangeFor('custom',now,'2024-02-30','2024-03-02'),null);
  assert.equal(rangeFor('custom',now,'2024-03-03','2024-03-02'),null);
  assert.equal(rangeFor('custom',now,'2024-03-01','2024-03-05'),null);
  const range=rangeFor('custom',now,'2024-02-29','2024-03-01');
  assert.equal(validRange(range.key,now),true);
  assert.equal(validRange('2024-02-30',now),false);
  const result=countRows({rows:['2024-02-28','2024-02-29','2024-03-01','2024-03-02'].map(date=>({date,total:123,source:'codex',model:'other'}))},range);
  assert.equal(result.total,246);
  assert.deepEqual(result.agents,[{name:'codex',value:246}]);
  assert.equal(validEntry({period:'all',models:{'private route':1},agents:{},thousands:5},now),false);
});

test('Circles isolate membership, consume invites once, enforce minimums and remove scores',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON');
  for(const file of ['schema','circles','circles'])db.exec(readFileSync(new URL('../league/'+file+'.sql',import.meta.url),'utf8'));
  const env={LIMIT:{limit:async()=>({success:true})},LEAGUE:{
    prepare(sql){return {bind(...args){
      const stmt=db.prepare(sql);
      return {run:()=>({meta:stmt.run(...args)}),first:()=>stmt.get(...args),all:()=>({results:stmt.all(...args)})};
    }};},
    batch(rows){db.exec('BEGIN');try{const out=rows.map(r=>r.run());db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}}
  }};
  const id='a'.repeat(32),alt='b'.repeat(32),code='c'.repeat(64),period='2026-01';
  async function call(who,action,payload,expected=200,room=id,key=period){
    const headers={Origin:'http://localhost:4317'};
    if(who)headers.Authorization='Bearer '+who.toString(16).padStart(64,'0');
    const body=payload?JSON.stringify(payload):undefined;
    if(body){headers['Content-Type']='application/json';headers['Content-Length']=String(Buffer.byteLength(body));}
    const res=await worker.fetch(new Request('https://example.org/v1/circles/'+room+'/'+action+'?period='+key,
      {method:body?'PUT':'GET',headers,body}),env);
    const value=await res.json();
    assert.equal(res.status,expected,action+' '+JSON.stringify(value));
    return value;
  }
  const entry={period,thousands:41,agents:{codex:41},models:{other:40}};
  await call(1,'create',{title:'Alpha',alias:'Sun',listed:true});
  await call(4,'create',{title:'Beta',alias:'Moon',listed:false},200,alt);
  await call(1,'board',null,403,alt);
  await call(0,'board',null,403);
  await call(1,'invite',{code,days:7,uses:2});
  assert.equal((await call(2,'preview',{code})).title,'Alpha');
  await call(2,'join',{alias:'Earth',code});
  await call(3,'join',{alias:'Earth',code},409);
  await call(2,'invite',{code,days:1,uses:2},403);
  await call(3,'join',{alias:'Mars',code});
  await call(4,'join',{alias:'Neptune',code},409);
  await call(2,'score',{...entry,prompt:'private'},403);
  await call(1,'score',entry);
  await call(2,'score',entry);
  assert.equal((await call(3,'board')).limited,true);
  await call(3,'score',entry);
  await call(3,'score',{...entry,thousands:60,history:{'2026-01-01':37}});
  const board=await call(2,'board');
  assert.equal(board.humans.length,3);
  assert.equal(board.humans[0].name,'Mars');
  assert.deepEqual(board.humans[0].history,{'2026-01-01':37});
  assert.equal(board.humans[1].history,undefined);
  await call(3,'score',{...entry,thousands:60});
  assert.equal((await call(2,'board')).humans[0].history,undefined);
  assert.equal(board.models[0].users,3);
  assert.equal(board.agents[0].thousands,123);
  assert.equal(board.roster,undefined);
  assert.equal((await call(2,'board',null,200,id,'all')).limited,true);
  assert.deepEqual((await call(0,'board',null,200,'open')).groups,[{name:'Alpha',thousands:142,users:3}]);
  await call(2,'withdraw',{period});
  assert.equal((await call(0,'board',null,200,'open')).groups.length,0);
  await call(2,'leave',{});
  await call(1,'remove',{alias:'Mars'});
  await call(3,'board',null,403);
  await call(1,'invite',{code,days:1,uses:1});
  await call(1,'revoke',{});
  await call(2,'preview',{code},404);
  await call(1,'dissolve',{});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM league_results').get().n,0);
  assert.equal((await call(4,'board',null,200,alt)).members,1);
  for(let i=1;i<=20;i++){
    await call(i,'join',{alias:'Star'+i},200,'open');
    await call(i,'score',entry,200,'open');
    if(i===19)assert.equal((await call(0,'board',null,200,'open')).limited,true);
  }
  assert.equal((await call(0,'board',null,200,'open')).humans.length,20);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM standings').get().n,0);
});

test('Shared history is opt-in, rounded and confined to the exact period',()=>{
  const now=Date.parse('2026-03-14');
  const score={period:'2026-02',thousands:20,models:{},agents:{}};
  const check=history=>validEntry({...score,history},now);
  assert.equal(validEntry(score,now),true);
  assert.equal(check({'2026-02-03':10}),true);
  assert.equal(check({'2026-02-03':10.1}),false);
  assert.equal(check({'2026-02-03':10,'2026-02-04':11}),false);
  assert.equal(check({'2026-02-29':10}),false);
  assert.equal(check({'2026-03-01':10}),false);
  assert.equal(check({name:1}),false);
  assert.equal(check(null),false);
});

test('Public history totals never double-count cache, agents or models',async()=>{
  const {publicDays}=await import('../collector/league/atlas/atlas.mjs');
  const item={date:'2026-02-28',totals:{tokens:321},tokenBreakdown:{cacheRead:121},
    clients:[{client:'codex',models:{a:{tokens:200},b:{tokens:121}}}]};
  const data=publicDays({contributions:[item]});
  assert.equal(countRows(data,{start:item.date,end:item.date}).total,321);
  assert.equal(data.rows.length,2);
  assert.throws(()=>publicDays({contributions:[item,item]}));
  assert.throws(()=>publicDays({contributions:[{...item,date:'2026-02-30'}]}));
});
