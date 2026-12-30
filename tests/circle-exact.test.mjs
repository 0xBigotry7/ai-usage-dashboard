import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import zlib from 'node:zlib';
import worker from '../league/worker.mjs';

const needsWrangler={skip:typeof zlib.createZstdDecompress!=='function' && 'wrangler needs Node 22.19'};

test('Private circles keep exact local counters separate from rounded and public scores',needsWrangler,async t=>{
  const scratch=await mkdtemp(join(tmpdir(),'circle-exact-'));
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
  const room='b'.repeat(32),code='e'.repeat(64),today='2026-05-31',month='2026-05';
  let now=Date.parse(today+'T15:00:00Z');
  t.mock.method(Date,'now',()=>now);
  async function call(who,action,data,status=200,id=room){
    const headers={Origin:'http://localhost:4317','Content-Type':'application/json'};
    if(who) headers.Authorization='Bearer '+String(who).padStart(64,'0');
    const url='https://example.org/v1/circles/'+id+'/'+action;
    const response=await worker.fetch(new Request(url,{method:data?'PUT':'GET',headers,body:JSON.stringify(data)}),env);
    const body=await response.json();
    assert.equal(response.status,status,action+' '+JSON.stringify(body));
    return body;
  }
  const board=(who,period=today)=>call(who,'board?period='+period);
  const publicBoard=()=>call(0,'board?period='+today,undefined,200,'open');
  const daily=tokens=>({period:today,tokens});
  const monthly=tokens=>({period:month,tokens});
  const rounded=thousands=>({period:today,thousands});
  const live=(who,...scores)=>call(who,'live',{scores});
  const capability={ok:true,live:true,exactTotals:true};
  assert.deepEqual(await call(1,'create',{title:'Orbit',alias:'Ada',listed:true}),capability);
  await call(1,'invite',{code,days:2,uses:2});
  assert.deepEqual(await call(2,'join',{alias:'Bea',code}),capability);
  assert.equal((await board(1)).exactTotals,true);
  assert.equal((await publicBoard()).exactTotals,undefined);
  assert.deepEqual(await call(1,'join',{alias:'Ada'},200,'open'),{ok:true});
  await call(1,'live',{scores:[daily(1)]},403,'open');
  await call(0,'live',{scores:[daily(1)]},401);
  await call(3,'live',{scores:[daily(1)]},403);
  for(const scores of [
    [daily(-1)],[daily(1.5)],[daily(1e13+1)],[daily('123')],[daily(null)],[daily(false)],
    [daily(1),monthly(0)],[daily(1),daily(2)],[daily(1),{period:month,thousands:1}],
    [{...daily(1),thousands:1}],[{...daily(1),models:{}}],[{...daily(1),history:{}}],
    [{period:'2026-05-30',tokens:1000}],[{period:'all',tokens:1000}],[rounded(0)]
  ]) await call(1,'live',{scores},400);
  await call(1,'score',{...daily(9),models:{},agents:{}},400);
  assert.equal((await board(1)).size,0);

  assert.deepEqual((await live(1,daily(0),monthly(1e13))).accepted,[today,month]);
  const zero=await board(1),hidden=await board(2);
  assert.deepEqual([zero.limited,zero.size,zero.tokens,zero.thousands],[true,1,0,0]);
  assert.deepEqual([hidden.limited,hidden.humans,hidden.tokens,hidden.thousands],[true,undefined,undefined,null]);
  assert.equal((await board(1,month)).tokens,1e13);
  assert.deepEqual((await live(1,daily(975))).accepted,[today]);
  assert.deepEqual((await live(1,daily(974))).skipped,[today]);
  assert.deepEqual((await live(2,daily(989),monthly(999))).accepted,[today,month]);
  assert.deepEqual((await live(2,daily(1000))).skipped,[today]);
  assert.deepEqual((await live(2,rounded(1))).skipped,[today]);
  assert.deepEqual((await board(1)).humans,[
    {name:'Bea',tokens:989,thousands:0},{name:'Ada',tokens:975,thousands:0}
  ]);
  assert.deepEqual((await publicBoard()).groups,[]);

  // A previous client contributes a whole-thousand score. Equal exact
  // measurements can upgrade precision. Delayed rounded reports cannot erase it.
  await call(3,'join',{alias:'Cy',code});
  await live(3,rounded(1));
  assert.deepEqual((await board(2)).humans[0],{name:'Cy',thousands:1});
  assert.deepEqual((await publicBoard()).groups,[{name:'Orbit',users:3,thousands:1}]);
  assert.deepEqual((await live(3,daily(1000))).accepted,[today]);
  await live(3,rounded(1));
  assert.deepEqual((await board(1)).humans[0],{name:'Cy',tokens:1000,thousands:1});
  await live(3,daily(1998));
  assert.deepEqual((await live(3,monthly(1997))).skipped,[month]);
  assert.deepEqual((await live(3,rounded(1))).skipped,[today]);
  await live(1,daily(1999));
  assert.deepEqual((await board(2)).humans.map(x=>x.tokens),[1999,1998,989]);
  assert.deepEqual((await publicBoard()).groups,[{name:'Orbit',users:3,thousands:2}]);
  assert.deepEqual((await live(3,rounded(2))).accepted,[today]);
  assert.deepEqual((await board(2)).humans[0],{name:'Cy',thousands:2});

  await call(3,'score',{...rounded(1),models:{},agents:{},minimum:2});
  assert.deepEqual((await live(3,daily(2010))).manual,[today]);
  assert.deepEqual((await board(1)).humans[1],{name:'Cy',thousands:1});
  await call(1,'withdraw',{period:today});
  assert.equal((await board(2)).size,2);
  assert.equal((await board(1,month)).humans[0].tokens,1e13);
  assert.deepEqual((await publicBoard()).groups,[]);
  now=Date.parse('2026-06-01T00:00:00Z');
  const expired=await board(2);
  assert.deepEqual([expired.size,expired.tokens,expired.humans],[1,undefined,undefined]);
  assert.equal((await board(1,month)).size,0);
});
