import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import zlib from 'node:zlib';
import worker from '../league/worker.mjs';

const needsWrangler={skip:typeof zlib.createZstdDecompress!=='function' && 'wrangler needs Node 22.19'};

test('Private live counters use current UTC periods, preserve manual scores and expire from all boards',needsWrangler,async t=>{
  const scratch=await mkdtemp(join(tmpdir(),'circle-live-'));
  process.env.WRANGLER_LOG_PATH=scratch;
  process.env.WRANGLER_REGISTRY_PATH=scratch;
  process.env.WRANGLER_SEND_METRICS='false';
  const {getPlatformProxy}=await import('wrangler');
  const proxy=await getPlatformProxy({
    configPath:fileURLToPath(new URL('../league/wrangler.example.jsonc',import.meta.url)),persist:false,
  });
  t.after(async()=>{await proxy.dispose();await rm(scratch,{recursive:true,force:true});});
  const db=proxy.env.LEAGUE;
  const sql=await readFile(new URL('../league/circles.sql',import.meta.url),'utf8');
  for(const statement of sql.split(/;\n(?=CREATE|INSERT)/)) await db.prepare(statement).run();
  const env={LEAGUE:db,LIMIT:{limit:async()=>({success:true})}};
  const id='a'.repeat(32),code='c'.repeat(64);
  const today='2026-03-30',month='2026-03';
  let now=Date.parse(today+'T23:59:55Z');
  t.mock.method(Date,'now',()=>now);
  async function call(who,action,data,status=200,room=id){
    const headers={Origin:'http://localhost:4317','Content-Type':'application/json'};
    if(who) headers.Authorization='Bearer '+String(who).padStart(64,'0');
    const url='https://example.org/v1/circles/'+room+'/'+action;
    const res=await worker.fetch(new Request(url,{method:data?'PUT':'GET',headers,body:JSON.stringify(data)}),env);
    const result=await res.json();
    assert.equal(res.status,status,action+' '+JSON.stringify(result));
    return result;
  }
  const board=(who,period,room=id)=>call(who,'board?period='+period,undefined,200,room);
  const daily=thousands=>({period:today,thousands});
  const monthly=thousands=>({period:month,thousands});
  const live=(who,...scores)=>call(who,'live',{scores});
  const receipt=(accepted,skipped=[],manual=[])=>({ok:true,accepted,skipped,manual});
  const stored=async()=> (await db.prepare('SELECT * FROM league_results ORDER BY member,period').all()).results;

  const create={title:'Pair',alias:'Sun',listed:true};
  assert.equal((await call(1,'create',create)).live,true);
  assert.equal((await call(1,'create',create)).live,true);
  await call(1,'invite',{code,days:7,uses:2});
  assert.equal((await call(2,'join',{alias:'Earth',code})).live,true);
  assert.equal((await call(2,'join',{alias:'Earth',code})).live,true);
  assert.equal((await board(1,today)).live,true);
  await call(0,'live',{scores:[daily(5)]},401);
  await call(3,'live',{scores:[daily(5)]},403);
  assert.deepEqual(await call(1,'join',{alias:'Sun'},200,'open'),{ok:true});
  await call(1,'live',{scores:[daily(5)]},403,'open');
  assert.equal((await board(1,today,'open')).live,undefined);
  await call(1,'live',{scores:[daily(1)],extra:1},400);
  for(const scores of [
    null,{},[],[null],[daily(1),daily(2)],[daily(1),monthly(2),monthly(3)],[daily(3),monthly(2)],
    [daily(0)],[daily(-1)],[daily(1e10+1)],[monthly(1.5)],[daily('2')],
    [daily(5),{...monthly(8),history:{[today]:5}}],[{...daily(5),models:{}}],[{...daily(5),agents:{}}],
    ...['all','2026-02','2026-03-29','2026-03-31','2026-03-29..2026-03-30','2026-03-30T00:00Z']
      .map(period=>[{period,thousands:5}])
  ]) await call(1,'live',{scores},400);
  assert.deepEqual(await stored(),[]);

  const first=await live(1,daily(2),monthly(5));
  assert.deepEqual(first,receipt([today,month]));
  const snapshot=await stored();
  assert.equal(snapshot.length,2);
  now+=1000;
  assert.deepEqual(await live(1,daily(2),monthly(5)),first);
  assert.deepEqual(await live(1,daily(1),monthly(4)),receipt([],[today,month]));
  assert.deepEqual(await live(1,daily(6)),receipt([],[today]));
  assert.deepEqual(await live(1,monthly(1)),receipt([],[month]));
  assert.deepEqual(await stored(),snapshot);
  assert.equal((await board(2,today)).humans,undefined);
  assert.deepEqual(await live(1,daily(6),monthly(10)),first);
  assert.deepEqual(await live(2,monthly(8),daily(3)),receipt([month,today]));
  const duo=await board(2,today);
  assert.deepEqual(duo.humans,[{name:'Sun',thousands:6},{name:'Earth',thousands:3}]);
  assert.deepEqual([duo.minimum,duo.models,duo.agents],[2,[],[]]);
  assert.deepEqual((await board(0,today,'open')).groups,[]);
  await call(2,'withdraw',{period:today});
  assert.equal((await board(1,today)).limited,true);
  assert.equal((await board(1,month)).humans.length,2);

  // A reviewed submission wins even when the live counter is higher. Older
  // submissions also keep the original three-person visibility threshold.
  const manual={...daily(4),agents:{},models:{},history:{[today]:4}};
  await call(2,'score',manual);
  assert.deepEqual(await live(2,daily(7),monthly(12)),receipt([month],[today],[today]));
  const old=await board(2,today);
  assert.deepEqual([old.minimum,old.thousands,old.humans],[3,4,undefined]);
  // A previously reviewed total for the month is a snapshot. It may be
  // older and lower than today's live score without blocking its update.
  await call(2,'score',{...monthly(1),agents:{},models:{},minimum:2});
  await call(2,'withdraw',{period:today});
  assert.deepEqual(await live(2,daily(6),monthly(12)),receipt([today],[month],[month]));
  await call(2,'withdraw',{period:month});
  assert.deepEqual(await live(2,monthly(12)),receipt([month]));
  await call(2,'score',{...manual,minimum:2});
  assert.deepEqual(await live(2,daily(7)),receipt([],[today],[today]));
  assert.deepEqual((await board(1,today)).humans[1],{name:'Earth',thousands:4,history:{[today]:4}});
  await call(3,'join',{alias:'Mars',code});
  await live(3,daily(3),monthly(20));
  assert.deepEqual((await board(0,today,'open')).groups,[{name:'Pair',users:3,thousands:13}]);

  // Visibility changes at midnight, even if every sender goes offline.
  now=Date.parse('2026-03-31T00:00:00Z');
  assert.deepEqual((await board(0,today,'open')).groups,[]);
  const previous=await board(2,today);
  assert.deepEqual([previous.size,previous.thousands,previous.humans],[1,4,undefined]);
  assert.equal((await board(1,month)).humans.length,3);
  await call(1,'live',{scores:[daily(7)]},400);
  await live(1,{period:'2026-03-31',thousands:3});
  assert.equal((await stored()).filter(row=>row.period===today).length,2);
  now=Date.parse('2026-04-01T00:00:00Z');
  assert.equal((await board(1,month)).size,0);
  assert.deepEqual((await board(0,month,'open')).groups,[]);
  await live(2,{period:'2026-04',thousands:1});
  assert.equal((await stored()).filter(row=>row.period===month).length,2);
  assert.equal((await board(2,today)).thousands,4);
  await call(2,'leave',{});
  await call(2,'live',{scores:[{period:'2026-04',thousands:2}]},403);
  assert.equal((await board(1,'2026-04')).size,0);

  // A full member can update the current period, but never evict reviewed
  // scores to make room for the extra automatic period.
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<118)
    INSERT INTO league_results
    SELECT room,member,date('2025-01-01','+'||i||' days'),1,'{"models":{},"agents":{}}',?
    FROM n,league_members WHERE room=? AND alias='Sun'`).bind(now,id).run();
  const april={period:'2026-04',thousands:1};
  const aprilDay={period:'2026-04-01',thousands:1};
  assert.deepEqual(await live(1,april,aprilDay),receipt([april.period],[aprilDay.period]));
  assert.deepEqual(await live(1,{...april,thousands:2}),receipt([april.period]));
  assert.equal((await board(1,'2025-01-01')).thousands,1);
});
