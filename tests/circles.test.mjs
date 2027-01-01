import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import worker,{isAllowedLoopbackOrigin,limitKey} from '../league/worker.mjs';
import {register} from 'node:module';
import {rangeFor,countRows,boardPlaces,modelLines} from '../collector/league/atlas/atlas.mjs';
import {validRange,validEntry} from '../league/circles.mjs';
import {label} from '../collector/league/stats.mjs';
import {API,INVITATIONS} from '../collector/league/addresses.mjs';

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
  // One period, one board: a day is not also a range, and nothing predates the tools.
  assert.equal(validRange('2024-03-04',now),true);
  assert.equal(validRange('2024-03-04..2024-03-04',now),false);
  assert.equal(validRange('1000-01',now),false);
  assert.equal(validRange('0001-01-01..2024-03-04',now),false);
  const result=countRows({rows:['2024-02-28','2024-02-29','2024-03-01','2024-03-02'].map(date=>({date,total:123,source:'codex',model:'other'}))},range);
  assert.equal(result.total,246);
  assert.deepEqual(result.agents,[{name:'codex',value:246}]);
  assert.equal(validEntry({period:'all',models:{'private route':1},agents:{},thousands:5},now),false);
});

// wrangler cannot be loaded by a Node without zstd (before 22.15), and asks for 22.19. CI also runs a newer one.
const needsWrangler={skip:typeof zlib.createZstdDecompress!=='function'&&'wrangler needs Node 22.19'};
// The local D1 that `wrangler dev` runs. A plain SQLite stand-in reports
// `meta.changes` without a trigger's writes, and so hid a join that failed.
async function localLeague(t){
  const scratch=await mkdtemp(join(tmpdir(),'league-d1-'));
  process.env.WRANGLER_LOG_PATH=scratch;
  process.env.WRANGLER_REGISTRY_PATH=scratch;
  process.env.WRANGLER_SEND_METRICS='false';
  const {getPlatformProxy}=await import('wrangler');
  const proxy=await getPlatformProxy({configPath:fileURLToPath(new URL('../league/wrangler.example.jsonc',import.meta.url)),persist:false});
  t.after(async()=>{await proxy.dispose();await rm(scratch,{recursive:true,force:true});});
  const db=proxy.env.LEAGUE;
  // Applied twice, as an operator who updates a deployment does.
  for(const file of ['schema','circles','circles']){
    const sql=readFileSync(new URL('../league/'+file+'.sql',import.meta.url),'utf8');
    for(const statement of sql.split(/;\n(?=CREATE|INSERT)/))await db.prepare(statement).run();
  }
  return db;
}
const allow={limit:async()=>({success:true})};
// The service knows a member by the digest of the whole Authorization value.
const bearer=who=>'Bearer '+who.toString(16).padStart(64,'0');
const digest=async who=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(bearer(who)))).toString('hex');

test('Circles isolate membership, consume invites once, enforce minimums and remove scores',needsWrangler,async t=>{
  const db=await localLeague(t);
  const env={LIMIT:allow,LEAGUE:db};
  const count=table=>db.prepare('SELECT COUNT(*) AS n FROM '+table).first('n');
  const id='a'.repeat(32),alt='b'.repeat(32),code='c'.repeat(64),period='2026-01';
  async function call(who,action,payload,expected=200,room=id,key=period){
    const headers={Origin:'http://localhost:4317'};
    if(who)headers.Authorization=bearer(who);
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
  // The answer was lost and the page asks again: same key, same result, and nobody else's circle.
  await call(1,'create',{title:'Alpha',alias:'Sun',listed:true});
  await call(5,'create',{title:'Alpha',alias:'Sun',listed:true},409);
  await call(4,'create',{title:'Beta',alias:'Moon',listed:false},200,alt);
  await call(1,'board',null,403,alt);
  await call(0,'board',null,403);
  await call(1,'invite',{code,days:7,uses:2});
  assert.equal((await call(2,'preview',{code})).title,'Alpha');
  await call(2,'join',{alias:'Earth',code});
  await call(2,'join',{alias:'Earth',code});
  assert.equal((await call(1,'board')).remaining,1);
  // Two memberships do not count as two submissions. Replacing a score
  // and posting for another period must each leave this window locked.
  const pair={...entry,minimum:2};
  // A private standings read authenticates the viewer, lists members and
  // computes visibility from one consistent D1 query, even for the owner.
  let statements=0;
  env.LEAGUE={prepare(sql){statements++;return db.prepare(sql);}};
  const initial=await call(1,'board');
  assert.equal(statements,1);
  assert.deepEqual(initial.roster.sort(),['Earth','Sun']);
  const memberBoard=await call(2,'board');
  assert.equal(statements,2);
  assert.equal(memberBoard.roster,undefined);
  assert.equal(memberBoard.remaining,undefined);
  env.LEAGUE=db;
  assert.deepEqual([initial.members,initial.minimum,initial.scoreMinimum,initial.size],[2,2,2,0]);
  await call(1,'score',{...pair,minimum:1},400);
  await call(1,'score',{...pair,minimum:'2'},400);
  await call(1,'score',{...pair,extra:1},400);
  await call(1,'score',pair);
  await call(1,'score',{...pair,thousands:50,history:{'2026-01-01':38}});
  await call(2,'score',{...pair,period:'2025-12'});
  const one=await call(2,'board');
  assert.deepEqual([one.limited,one.size,one.thousands,one.humans],[true,1,null,undefined]);
  await call(2,'score',pair);
  const duo=await call(2,'board');
  assert.deepEqual(duo.humans,[
    {name:'Sun',thousands:50,history:{'2026-01-01':38}},
    {name:'Earth',thousands:41}
  ]);
  assert.deepEqual([duo.size,duo.minimum,duo.models,duo.agents],[2,2,[],[]]);
  // Tie order still follows the alias index. A ranked
  // response never spills private roster or invitation fields.
  await call(2,'score',{...pair,thousands:50});
  const tied=await call(2,'board');
  assert.deepEqual(tied.humans.map(x=>x.name),['Earth','Sun']);
  assert.equal(tied.roster,undefined);
  assert.equal(tied.expires,undefined);
  await call(2,'score',pair);
  await call(4,'board',null,403);
  assert.deepEqual((await call(0,'board',null,200,'open')).groups,[]);
  // A client that only describes three-person visibility restores the
  // original protection. Only replacing that score can lift it again.
  await call(2,'score',entry);
  const mixed=await call(1,'board');
  assert.deepEqual([mixed.minimum,mixed.scoreMinimum,mixed.limited,mixed.humans],[3,2,true,undefined]);
  await call(2,'score',pair);
  assert.equal((await call(1,'board')).humans.length,2);
  await call(2,'withdraw',{period});
  const again=await call(1,'board');
  assert.deepEqual([again.limited,again.size,again.thousands,again.humans],[true,1,50,undefined]);

  await call(3,'join',{alias:'Earth',code},409);
  await call(2,'invite',{code,days:1,uses:2},403);
  await call(3,'join',{alias:'Mars',code});
  await call(4,'join',{alias:'Neptune',code},409);
  // What is wrong with a request is told apart from who may send it.
  await call(2,'score',{...entry,prompt:'private'},400);
  await call(2,'revoke',{},403);
  await call(1,'leave',{},403);
  await call(1,'rename',{},404);
  await call(1,'score',entry);
  await call(2,'score',entry);
  // A board below its minimum shows no rows, but counts the scores and confirms the member's own.
  const waiting=await call(3,'board');
  assert.deepEqual([waiting.limited,waiting.size,waiting.thousands,waiting.humans],[true,2,null,undefined]);
  assert.equal((await call(2,'board')).thousands,41);
  await call(3,'score',entry);
  await call(3,'score',{...entry,thousands:60,models:{other:40,'gpt-5.5':20},history:{'2026-01-01':37}});
  const board=await call(2,'board');
  assert.equal(board.humans.length,3);
  assert.equal(board.humans[0].name,'Mars');
  assert.deepEqual(board.humans[0].history,{'2026-01-01':37});
  assert.equal(board.humans[1].history,undefined);
  await call(3,'score',{...entry,thousands:60});
  assert.equal((await call(2,'board')).humans[0].history,undefined);
  // A model that one member reports is that member's own split, not an aggregate.
  assert.deepEqual(board.models,[{name:'other',users:3,thousands:120}]);
  assert.equal(board.size,3);
  assert.equal(board.agents[0].thousands,123);
  assert.equal(board.roster,undefined);
  assert.equal((await call(2,'board',null,200,id,'all')).limited,true);
  assert.deepEqual((await call(0,'board',null,200,'open')).groups,[{name:'Alpha',thousands:142,users:3}]);
  await call(2,'withdraw',{period});
  assert.equal((await call(0,'board',null,200,'open')).groups.length,0);
  await call(2,'leave',{});
  // Whoever is removed cannot come back with the invitation that is still open.
  assert.equal((await call(1,'board')).remaining,0);
  await call(1,'invite',{code,days:7,uses:5});
  await call(1,'remove',{alias:'Mars'});
  await call(3,'board',null,403);
  await call(3,'join',{alias:'Mars',code},409);
  await call(1,'invite',{code,days:1,uses:1});
  await call(1,'revoke',{});
  await call(2,'preview',{code},404);
  await call(1,'dissolve',{});
  assert.equal(await count('league_results'),0);
  assert.equal((await call(4,'board',null,200,alt)).members,1);
  for(let i=1;i<=20;i++){
    await call(i,'join',{alias:'Star'+i},200,'open');
    if(i===1)await call(i,'score',pair,400,'open');
    await call(i,'score',entry,200,'open');
    if(i===19)assert.equal((await call(0,'board',null,200,'open')).limited,true);
  }
  assert.equal((await call(0,'board',null,200,'open')).humans.length,20);
  assert.equal(await count('standings'),0);

  // A member can hold only so many periods on one board, but can always replace one.
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<119)
    INSERT INTO league_results SELECT 'open',?,'2025-01-01..2025-01-'||(100+i),1,'{}',? FROM n`).bind(await digest(1),Date.now()).run();
  await call(1,'score',{...entry,period:'all'},409,'open');
  await call(1,'score',{...entry,thousands:42},200,'open');

  // A board longer than one answer still answers, and still shows a member the own row.
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO league_members SELECT 'open','bulk'||i,'Bulk '||i,0 FROM n`).run();
  await db.prepare("INSERT INTO league_results SELECT 'open',member,?,1000,?,0 FROM league_members WHERE member LIKE 'bulk%'")
    .bind(period,JSON.stringify({models:{},agents:{}})).run();
  const long=await call(2,'board',null,200,'open');
  assert.equal(long.size,5020);
  assert.equal(long.humans.length,5001);
  assert.deepEqual(long.humans.at(-1),{name:'Star2',thousands:41,place:5002});
  assert.equal((await call(0,'board',null,200,'open')).humans.length,5000);
});

test('Names may be written in any script, in one normal form',needsWrangler,async t=>{
  for(const name of ['น้ำ','टीम','コア・チーム',"L'équipe",'Zoë 2']) assert.equal(label(name),name);
  assert.equal(label('Cafe\u0301'),'Café');
  assert.equal(label(' 核心\u3000小队 '),'核心 小队');
  assert.equal(label('A  \u3000B'),'A B');
  // The Hangul fillers are letters that show nothing.
  for(const name of ['','-x','\u0301a','a\u200bb','a\nb','x'.repeat(25),7,'\u3164','a\u3164b','\uffa0']) assert.equal(label(name),null);

  const db=await localLeague(t);
  const send=(alias,title)=>{
    const body=JSON.stringify({title,alias,listed:false});
    return worker.fetch(new Request('https://example.org/v1/circles/'+'d'.repeat(32)+'/create',{method:'PUT',body,
      headers:{Origin:'http://localhost:4317',Authorization:'Bearer '+'1'.repeat(64),'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body))}}),
      {LIMIT:allow,LEAGUE:db});
  };
  assert.equal((await send('Cafe\u0301','Team')).status,400);
  assert.equal((await send("L'équipe",'コア・チーム')).status,200);
});

test('A name with a blocked word is refused and leaves nothing behind',needsWrangler,async t=>{
  const db=await localLeague(t);
  await db.prepare("INSERT INTO league_words(word,whole) VALUES('badword',0),('坏词',0)").run();
  const send=async(who,room,action,payload)=>{
    const body=JSON.stringify(payload);
    const res=await worker.fetch(new Request('https://example.org/v1/circles/'+room+'/'+action,{method:'PUT',body,
      headers:{Origin:'http://localhost:4317',Authorization:bearer(who),'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body))}}),
      {LIMIT:allow,LEAGUE:db});
    return [res.status,(await res.json()).error];
  };
  const count=table=>db.prepare('SELECT COUNT(*) AS n FROM '+table).first('n');
  const room='e'.repeat(32),refused=[422,'Name not allowed'];
  assert.deepEqual(await send(1,room,'create',{title:'B.a.d Word',alias:'Sun',listed:true}),refused);
  assert.deepEqual(await send(1,room,'create',{title:'Team',alias:'坏 词',listed:false}),refused);
  assert.deepEqual(await send(1,'open','join',{alias:'b4dword'}),refused);
  assert.deepEqual([await count('league_rooms'),await count('league_members')],[1,0]);
  assert.deepEqual(await send(1,room,'create',{title:'Team',alias:'Sun',listed:false}),[200,undefined]);
  assert.deepEqual(await send(1,'open','join',{alias:'Sun'}),[200,undefined]);
  // A member from before the word was blocked stays one.
  await db.prepare("UPDATE league_members SET alias='badword' WHERE room='open'").run();
  assert.deepEqual(await send(1,'open','join',{alias:'badword'}),[200,undefined]);
});

test('The rate limit counts an IPv6 network, normalizes case/zeros, and survives malformed addresses',()=>{
  assert.equal(limitKey('203.0.113.7'),'203.0.113.7');
  assert.equal(limitKey('2001:db8:1:2:3:4:5:6'),limitKey('2001:db8:1:2::9'));
  assert.equal(limitKey('2001:0DB8:0001:0002::9'),limitKey('2001:db8:1:2::9'));
  assert.equal(limitKey('0000:0000:0000:0000::1'),limitKey('::1'));
  assert.notEqual(limitKey('2001:db8:1:2::9'),limitKey('2001:db8:1:3::9'));
  assert.equal(limitKey('2001:db8::1'),'2001:db8:0:0');
  // Malformed IPv6 with >8 groups around "::" or multiple "::" must never throw RangeError.
  for(const malformed of ['1:2:3:4:5::6:7:8:9','1:2:3:4:5:6:7:8::','2001::db8::1','2001:zzzz::1','']){
    assert.equal(typeof limitKey(malformed),'string',malformed);
  }
  // Loopback origin check validates TCP port range 1..65535 strictly.
  for(const ok of ['http://127.0.0.1:1','http://localhost:4317','http://[::1]:65535']){
    assert.equal(isAllowedLoopbackOrigin(ok),true,ok);
  }
  for(const bad of ['http://127.0.0.1:0','http://localhost:00080','http://127.0.0.1:65536','http://localhost:99999','https://localhost:4317']){
    assert.equal(isAllowedLoopbackOrigin(bad),false,bad);
  }
});

test('League and Circles enforce streaming byte caps regardless of missing or forged Content-Length',async()=>{
  const env={
    LIMIT:allow,
    LEAGUE:{prepare(){return {bind(){return {first:async()=>null,all:async()=>({results:[]}),run:async()=>({})};}};},batch:async()=>[]},
  };
  const auth='Bearer '+'a'.repeat(64);
  const origin='http://127.0.0.1:4317';

  // Streamed >256-byte body with forged small Content-Length on PUT /v1/league.
  const bigLeague=JSON.stringify({period:'2026-01',tier:'Private',thousands:10,pad:'x'.repeat(300)});
  for(const headers of [
    {Origin:origin,Authorization:auth,'Content-Type':'application/json'},
    {Origin:origin,Authorization:auth,'Content-Type':'application/json','Content-Length':'10'},
  ]){
    const res=await worker.fetch(new Request('https://example.org/v1/league',{method:'PUT',headers,body:bigLeague}),env);
    assert.equal(res.status,400);
    assert.equal((await res.json()).error,'Invalid payload');
  }

  // Streamed >8192-byte body with missing or forged Content-Length on PUT /v1/circles/...
  const bigCircle=JSON.stringify({alias:'Sun',pad:'x'.repeat(9000)});
  for(const headers of [
    {Origin:origin,Authorization:auth,'Content-Type':'application/json'},
    {Origin:origin,Authorization:auth,'Content-Type':'application/json','Content-Length':'16'},
  ]){
    const res=await worker.fetch(new Request('https://example.org/v1/circles/open/join',{method:'PUT',headers,body:bigCircle}),env);
    assert.equal(res.status,400);
    assert.equal((await res.json()).error,'Invalid payload');
  }

  // Invalid loopback port in Origin is rejected with 403.
  const badPort=await worker.fetch(new Request('https://example.org/v1/league',{method:'GET',headers:{Origin:'http://127.0.0.1:65536'}}),env);
  assert.equal(badPort.status,403);
});

test('The Worker expires old scores, answers a preflight and refuses a flood or a foreign page',needsWrangler,async t=>{
  const db=await localLeague(t);
  const env={LIMIT:allow,LEAGUE:db};
  const ask=(method,headers,limit=allow)=>worker.fetch(new Request('https://example.org/v1/circles/open/board?period=all',{method,headers}),{...env,LIMIT:limit});
  const origin={Origin:'http://127.0.0.1:4317'};
  const preflight=await ask('OPTIONS',origin);
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),origin.Origin);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'),/PUT/);
  assert.equal(preflight.headers.get('Access-Control-Max-Age'),'86400');
  const foreign=await ask('GET',{Origin:'https://elsewhere.example'});
  assert.deepEqual([foreign.status,await foreign.json()],[403,{error:'Origin not allowed'}]);
  const flood=await ask('GET',origin,{limit:async()=>({success:false})});
  assert.deepEqual([flood.status,flood.headers.get('Retry-After'),await flood.json()],[429,'60',{error:'Too many requests'}]);
  assert.equal((await ask('GET',origin)).status,200);
  const refused=await ask('DELETE',origin);
  assert.deepEqual([refused.status,refused.headers.get('Allow')],[405,'GET, PUT']);
  // A browser may name the character set with the type.
  const body=JSON.stringify({alias:'Vega'});
  const joined=await worker.fetch(new Request('https://example.org/v1/circles/open/join',{method:'PUT',body,
    headers:{...origin,Authorization:bearer(9),'Content-Type':'application/json; charset=utf-8','Content-Length':String(body.length)}}),env);
  assert.equal(joined.status,200);
  // The pages answer a HEAD as they answer a GET.
  for(const path of ['/','/join'])
    assert.equal((await worker.fetch(new Request('https://example.org'+path,{method:'HEAD'}),env)).status,200);

  const day=86400000,now=Date.now();
  await db.prepare('INSERT INTO league_members VALUES(?,?,?,?)').bind('open','m','Old',0).run();
  const score=db.prepare('INSERT INTO league_results VALUES(?,?,?,?,?,?)');
  await score.bind('open','m','all',5,'{}',now-91*day).run();
  await score.bind('open','m','2026-01',5,'{}',now-89*day).run();
  const standing=db.prepare('INSERT INTO standings VALUES(?,?,?,?)');
  await standing.bind('m','2001-01',5,'Private').run();
  await standing.bind('m',new Date(now).toISOString().slice(0,7),5,'Private').run();
  await worker.scheduled(null,env);
  assert.deepEqual((await db.prepare('SELECT period FROM league_results').all()).results,[{period:'2026-01'}]);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM standings').first('n'),1);

  // A database from before the circles still loses its old standings.
  await standing.bind('n','2001-01',5,'Private').run();
  await db.exec('DROP TABLE league_results');
  await assert.rejects(worker.scheduled(null,env));
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM standings').first('n'),1);
});

// The Circles tab draws through the functions it is handed, so a page that only
// remembers what was put on it is enough to press its buttons and read its texts.
// The page loads its QR code library under a name that Node does not take for a module.
register('data:text/javascript,'+encodeURIComponent(
  "export const load=(url,context,next)=>next(url,url.endsWith('.vendor')?{...context,format:'module'}:context);"));
class Piece{
  constructor(tag,text=''){this.tag=tag;this.text=text;this.children=[];this.dataset={};this.attributes={};this.value='';}
  append(child){this.children.push(child);child.parent=this;}
  remove(){this.parent.children=this.parent.children.filter(x=>x!==this);}
  replaceChildren(){this.children=[];}
  setAttribute(name,value){this.attributes[name]=String(value);}
  checkValidity(){return /^\d+$/.test(this.value)&&+this.value>=this.min&&+this.value<=this.max;}
  all(){return [this,...this.children.flatMap(x=>x.all())];}
  querySelectorAll(tag){return this.all().filter(x=>x.tag===tag);}
  find(text){return this.all().find(x=>x.text===text);}
  alerts(){return this.all().filter(x=>x.attributes.role==='alert').map(x=>x.text);}
}
async function circlesPage(t,{rooms={},range='month',models=[]}={}){
  const {manage}=await import('../collector/league/atlas/circles.mjs');
  const store=new Map([['league/circles/v1',JSON.stringify(rooms)]]);
  globalThis.localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
  const fetched=globalThis.fetch;
  t.after(()=>{globalThis.fetch=fetched;delete globalThis.localStorage;});
  const el=(parent,tag,text,cls)=>{const piece=new Piece(tag,text);piece.className=cls;parent.append(piece);return piece;};
  const page={root:new Piece('main'),boards:[],sent:[],saved:()=>JSON.parse(store.get('league/circles/v1'))};
  page.policy = { feeds: true, cloud: true };
  const date=new Date().toISOString().slice(0,10);
  page.overview={date,at:Date.now(),today:1501280,month:1501280,partial:true};
  page.answer = answer => {
    globalThis.fetch = async (url, options) => {
      if (url === '../network') return Response.json(page.policy);
      if (url === '../overview') {
        if(!page.policy.cloud)return new Response(null,{status:403});
        return page.overview?Response.json(page.overview):new Response(null,{status:204});
      }
      page.sent.push({url, ...options});
      return answer();
    };
  };
  page.press=text=>[page.dialog,page.root].find(x=>x?.find(text)).find(text).onclick();
  page.open=()=>manage({root:page.root,circles:page.circles,el,div:(p,c)=>el(p,'div',undefined,c),
    btn:(p,text,click,cls)=>Object.assign(el(p,'button',text,cls),{onclick:click}),
    select:(p,items,value)=>Object.assign(el(p,'select'),{value}),
    modal:title=>page.dialog=new Piece('dialog',title),close(){},hero(){},render(){},valid:()=>true,member(){},
    t:english=>english,single:count=>count===1,num:String,standings:(list,entries)=>page.boards.push(entries),
    r:rangeFor(range,Date.now()),stats:{total:5e6,days:[],models,agents:[]},partial:false});
  return page;
}
const json=(body,status=200)=>()=>new Response(JSON.stringify(body),{status});

// Exercise the real enrollment and polling code with an isolated storage
// area and a host that has only synthetic local counters.
async function livePage(t,rooms={}){
  const {watchCircles}=await import('../collector/league/atlas/circles.mjs');
  const win=new EventTarget(),doc=new EventTarget();
  t.after(()=>{win.dispatchEvent(new Event('pagehide'));delete globalThis.window;delete globalThis.document;});
  const page=await circlesPage(t,{rooms});
  doc.querySelector=()=>null;
  Object.assign(globalThis,{window:win,document:doc});
  const now=Date.now(), date=new Date(now).toISOString().slice(0,10);
  const input={scanned:false,partial:true,circleEnabled:true,rows:[
    {date,device:'local',source:'codex',model:'never-sent',total:3456000000}
  ]};
  const messages=[];
  const circles=watchCircles(input,{native:{postMessage:v=>messages.push(v)}},()=>{});
  page.circles=circles;
  return Object.assign(page,{input,doc,win,date,messages});
}

test('Creating or accepting a private invitation ranks immediately, with no second click',async t=>{
  for(const action of ['create','join']){
    await t.test(action,async t=>{
      const page=await livePage(t);
      await page.open();
      if(action==='join'){
        page.press('Join by invitation');
        page.dialog.querySelectorAll('input')[0].value='a'.repeat(32)+'.'+'b'.repeat(64);
        page.answer(json({title:'Alpha',expires:Date.now()+9000}));
        await page.press('Preview · send code only');
      }else{
        page.press('Create circle');
        page.dialog.querySelectorAll('input')[0].value='Alpha';
      }
      assert.ok(page.dialog.all().some(x=>x.text.includes('including synced usage') &&
        x.text.includes('Daily history and breakdowns stay private by default')));
      const periods=[page.date,page.date.slice(0,7)];
      page.answer(()=>page.sent.at(-1).url.endsWith('/live')
        ?Response.json({ok:true,accepted:periods,skipped:[]})
        :Response.json({ok:true,live:true}));
      await page.press(action==='create'?'Create circle':'Confirm membership');
      await page.circles.receive();
      const [[id,room]]=Object.entries(page.saved());
      assert.equal(room.live,true);
      assert.equal(room.pending,undefined);
      assert.deepEqual(page.sent.slice(-2).map(x=>x.url.split('/').at(-1)),[action,'live']);
      assert.deepEqual(JSON.parse(page.sent.at(-1).body),{scores:periods.map(period=>({period,tokens:1501280}))});
      assert.equal(page.circles.status(id).phase,'synced');
      assert.deepEqual(page.messages,['circles-off','circles-on']);
    });
  }
});

test('A cold overview retries, reuses existing totals and never reads logs or imported rows',async t=>{
  const id='e'.repeat(32),key='c'.repeat(64);
  const page=await livePage(t,{[id]:{title:'Test',key}});
  const sample=page.overview;
  page.overview=null;
  page.answer(()=>{
    const {url}=page.sent.at(-1);
    if(url.endsWith('/live'))return Response.json({ok:true,accepted:[page.date,page.date.slice(0,7)],skipped:[]});
    return Response.json({title:'Test',alias:'Ada',members:2,minimum:2,live:true,limited:true,size:1,tokens:0,thousands:0});
  });
  await page.open();
  await page.press('Enable automatic ranking');
  await page.circles.receive();
  assert.equal(page.circles.status(id).phase,'waiting');
  assert.ok(page.root.find('Waiting for their device'));
  page.overview={...sample,today:0,month:12};
  page.input.loading=true;
  page.input.rows.push({total:3456000000,device:'Imported'});
  await page.circles.receive();
  const puts=()=>page.sent.filter(x=>x.method==='PUT');
  assert.deepEqual(puts().map(x=>JSON.parse(x.body)),[{scores:[{period:page.date,tokens:0},{period:page.date.slice(0,7),tokens:12}]}]);
  assert.ok(page.sent.every(x=>x.url.includes('/board?')||x.url.endsWith('/live')));
  page.input.circleEnabled=false;
  page.overview.month=13;
  await page.circles.receive();
  assert.equal(puts().length,1);
});

test('Older memberships can opt in, follow a peer, pause, resume and withdraw without a repost',async t=>{
  const id='e'.repeat(32),key='c'.repeat(64);
  const page=await livePage(t,{[id]:{title:'Alpha',key}});
  const info={title:'Alpha',alias:'Ada',members:2,live:true,size:2,minimum:2,scoreMinimum:2};
  let rival=1300;
  page.answer(()=>{
    const {url}=page.sent.at(-1);
    if(url.endsWith('/live'))return Response.json({ok:true,accepted:[page.date,page.date.slice(0,7)],skipped:[]});
    if(url.endsWith('/withdraw'))return Response.json({ok:true});
    const humans=[{name:'Ada',thousands:1501},{name:'Sam',thousands:rival}].sort((a,b)=>b.thousands-a.thousands);
    return Response.json({...info,humans});
  });
  await page.open();
  assert.deepEqual(page.sent.map(x=>x.method),['GET']);
  assert.equal(page.saved()[id].live,undefined);
  await page.press('Enable automatic ranking');
  await page.circles.receive();
  assert.equal(page.saved()[id].live,true);
  assert.ok(page.root.find('Lead'));
  await new Promise(resolve=>setImmediate(resolve)); // Finish the automatic read after the receipt.
  rival=1620;
  await page.circles.onPoll();
  assert.ok(page.root.find('Gap to next rank'));
  assert.equal(page.root.find('Review my score'),undefined);
  await page.press('Pause updates');
  assert.equal(page.saved()[id].live,false);
  page.overview.today=page.overview.month=2111000;
  await page.circles.receive();
  assert.equal(page.sent.filter(x=>x.method==='PUT').length,1);
  await page.press('Resume updates');
  await page.circles.receive();
  page.press('Withdraw this score');
  assert.ok(page.dialog.find('Withdrawing pauses automatic updates in this circle.'));
  await page.press('Confirm once');
  assert.equal(page.saved()[id].live,false);
  await page.circles.receive();
  assert.deepEqual(page.sent.filter(x=>x.method==='PUT').map(x=>x.url.split('/').at(-1)),['live','live','withdraw']);
});

test('Quiet circles back off, local receipts and refocus refresh immediately, hidden tabs stay offline',async t=>{
  const id='e'.repeat(32),key='c'.repeat(64);
  let clock=Date.parse(new Date().toISOString().slice(0,10)+'T12:00:00Z'),tick;
  t.mock.method(Date,'now',()=>clock);
  t.mock.method(globalThis,'setInterval',(callback,ms)=>{
    assert.equal(ms,15000);
    tick=callback;
    return 12345;
  });
  const page=await livePage(t,{[id]:{title:'Alpha',key}});
  let rival=1300;
  page.answer(()=>{
    if(page.sent.at(-1).method==='PUT')return Response.json({ok:true,accepted:[page.date,page.date.slice(0,7)],skipped:[]});
    return Response.json({title:'Alpha',alias:'Ada',members:2,live:true,size:2,minimum:2,
      humans:[{name:'Ada',thousands:1501},{name:'Sam',thousands:rival}].sort((a,b)=>b.thousands-a.thousands)});
  });
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  const advance=async n=>{
    for(let i=0;i<n;i++){
      clock+=15000;
      page.overview.at=clock;
      await tick();
      await settle();
    }
  };
  await page.open();
  await page.press('Enable automatic ranking');
  await page.circles.receive();
  await settle();
  page.sent.length=0;
  await advance(12);
  assert.ok(page.sent.length<=6 && page.sent.length>=5);
  assert.ok(page.sent.every(x=>x.method==='GET'));
  assert.ok(page.root.find('Lead'));
  rival=1620;
  await advance(4);
  assert.ok(page.root.find('Gap to next rank'));
  page.sent.length=0;
  await advance(1);
  assert.deepEqual(page.sent.map(x=>x.method),['GET']);
  await advance(10);
  page.sent.length=0;
  page.overview.month++;
  await advance(1);
  assert.deepEqual(page.sent.map(x=>x.method),['PUT','GET']);
  page.doc.hidden=true;
  page.doc.dispatchEvent(new Event('visibilitychange'));
  page.win.dispatchEvent(Object.assign(new Event('storage'),{key:'league/circles/v1'}));
  page.sent.length=0;
  await advance(4);
  assert.equal(page.sent.length,0);
  page.doc.hidden=false;
  page.doc.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.deepEqual(page.sent.map(x=>x.method),['GET']);
});

test('Revoking cloud permission keeps the last visible standings, with no key sent and no removal',async t=>{
  const id='e'.repeat(32),key='c'.repeat(64);
  const page=await livePage(t,{[id]:{title:'Alpha',key}});
  page.answer(json({title:'Alpha',alias:'Ada',members:2,live:true,limited:true,minimum:2,size:1}));
  await page.open();
  await page.press('Enable automatic ranking');
  await page.circles.receive();
  await new Promise(resolve=>setImmediate(resolve));
  const prior=page.sent.length;
  page.policy.cloud=false;
  await page.circles.onPoll();
  assert.ok(page.root.find('1 / 2'));
  assert.equal(page.sent.length,prior);
  assert.equal(page.root.find('Forget local key'),undefined);
  assert.equal(page.saved()[id].key,key);
  await page.press('Pause updates');
  assert.equal(page.saved()[id].live,false);
  assert.equal(page.sent.length,prior);
});

test('A private circle adapts to both membership and active scores without breaking ties',async t=>{
  const id='a'.repeat(32);
  const page=await circlesPage(t,{rooms:{[id]:{title:'Alpha',key:'b'.repeat(64),live:true}}});
  async function view(members,totals,alias='Ada'){
    const humans=totals.map((thousands,i)=>({thousands,name:['Kai','Mo','Ada','Lou','Tao'][i]}));
    page.answer(json({title:'Alpha',members,alias,humans,live:true,minimum:2,size:humans.length}));
    page.root.replaceChildren();
    page.boards=[];
    await page.open();
    return cls=>page.root.all().find(el=>el.className===cls);
  }
  const duo=await view(2,[50,40],'Mo');
  assert.ok(duo('circle-duel'));
  assert.equal(page.boards.length,0);
  const incomplete=await view(5,[50,40],'Mo');
  assert.ok(!incomplete('circle-duel')&&!incomplete('circle-podium'));
  assert.equal(page.boards[0].length,2);
  const three=await view(3,[50,40,30]);
  assert.equal(three('circle-podium').children.length,3);
  assert.ok(three('circle-position').find('#3 / 3'));
  assert.equal(page.boards.length,0);
  const five=await view(5,[50,40,30,20,10],'Tao');
  assert.ok(five('circle-podium'));
  assert.ok(five('circle-position').find('#5 / 5'));
  assert.equal(page.boards[0].length,5);
  for(const totals of [[50,50,30,20],[50,40,40,20],[50,40,30,30]]){
    const tie=await view(4,totals);
    assert.equal(tie('circle-podium'),undefined);
    assert.equal(page.boards[0].length,4);
  }
  const observing=await view(4,[50,40,30],'Lou');
  assert.ok(observing('circle-podium'));
  assert.equal(observing('circle-position'),undefined);
});

test('A recovered join requires the live capability and never promotes a legacy pending key',async t=>{
  const id='e'.repeat(32),key='c'.repeat(64);
  for(const [pending,capable,expected] of [[true,true,true],[true,false,false],[false,true,false]]){
    const page=await circlesPage(t,{rooms:{[id]:{key,pending:true,...(pending?{live:true}:{})}}});
    page.answer(json({title:'Alpha',alias:'Ada',members:1,limited:true,minimum:2,live:capable}));
    await page.open();
    assert.equal(!!page.saved()[id].live,expected);
    assert.ok(!page.saved()[id].pending);
  }
});

test('The Mac background page yields to the foreground and rechecks privacy before every write',async t=>{
  const {backgroundCircles}=await import('../collector/league/atlas/circles.mjs');
  const id='e'.repeat(32),key='c'.repeat(64);
  const page=await circlesPage(t,{rooms:{[id]:{key,live:true}}});
  const writer=backgroundCircles();
  const date=new Date().toISOString().slice(0,10);
  page.answer(json({ok:true,accepted:[date,date.slice(0,7)],skipped:[]}));
  localStorage.setItem('league/circles/foreground',String(Date.now()));
  assert.equal(await writer.enabled(),false);
  await writer.update();
  localStorage.setItem('league/circles/foreground','0');
  assert.equal(await writer.enabled(),true);
  await writer.update();
  await writer.update();
  page.policy.cloud=false;
  assert.equal(await writer.enabled(),false);
  await writer.update();
  assert.equal(page.sent.length,1);
  assert.ok(page.sent[0].url.endsWith('/live'));
  writer.stop();
});

test('A background update stops after a membership refusal, preserving the local key',async t=>{
  const {backgroundCircles}=await import('../collector/league/atlas/circles.mjs');
  const id='e'.repeat(32),key='c'.repeat(64);
  const page=await circlesPage(t,{rooms:{[id]:{key,live:true}}});
  const writer=backgroundCircles();
  page.answer(json({error:'Members only'},403));
  await writer.update();
  assert.equal(await writer.enabled(),false);
  assert.deepEqual(page.saved()[id],{key,live:false});
  await writer.update();
  assert.equal(page.sent.length,1);
  writer.stop();
});

test('An open circle view checks current privacy consent before sending a membership key',async t=>{
  const page=await circlesPage(t,{rooms:{open:{title:'Open League',key:'k'}}});
  page.policy.cloud=false;
  page.answer(()=>assert.fail('unexpected request'));
  await page.open();
  assert.deepEqual(page.sent,[]);
});

test('A member sees the own row ranked and counted like every other',async t=>{
  const page=await circlesPage(t,{rooms:{open:{title:'Open League',key:'k'}}});
  page.answer(json({title:'Open League',alias:'Vega',minimum:20,members:4,size:4,models:[],agents:[],
    humans:[['Alder',50],['Vega',30],['Birch',30],['Cedar',10]].map(([name,thousands])=>({name,thousands}))}));
  await page.open();
  const [board]=page.boards,{places,total}=boardPlaces(board);
  assert.deepEqual(board.map(x=>[x.name,places.get(x),x.self]),[['Alder',1,false],['Vega',2,true],['Birch',2,false],['Cedar',4,false]]);
  assert.equal(total,120000);
  // A trial row beside a board keeps out of the others' places and shares.
  const trial=boardPlaces([{value:9,mine:true,place:1},{value:8},{value:8}]);
  assert.deepEqual([...trial.places.values()],[1,1]);
  assert.equal(trial.total,16);
});

test('A board that cannot be read says why, and only a refused key is offered for forgetting',async t=>{
  const page=await circlesPage(t,{rooms:{open:{title:'Open League',key:'k'}}});
  page.answer(()=>{throw new TypeError('Failed to fetch');});
  await page.open();
  assert.deepEqual(page.root.alerts(),['No answer from the League service. Check the connection and try again.']);
  assert.ok(page.root.find('Try again'));
  assert.equal(page.root.find('Forget local key'),undefined);
  page.answer(()=>new Response('<html>bad gateway',{status:502}));
  await page.press('Try again');
  assert.deepEqual(page.root.alerts(),['The League service is unavailable. Try again later.']);
  page.answer(json({error:'Members only'},403));
  await page.press('Try again');
  assert.match(page.root.alerts()[0],/not a member/);
  assert.ok(page.root.find('Forget local key'));
  assert.equal(page.root.find('Try again'),undefined);
});

test('A key is kept before it is sent, so a lost answer loses neither circle nor membership',async t=>{
  const page=await circlesPage(t);
  await page.open();
  page.press('Join Open League');
  page.answer(()=>{throw new TypeError('Load failed');});
  await page.press('Confirm membership');
  const kept=page.saved().open;
  assert.equal(kept.pending,true);
  await page.press('Confirm membership');
  assert.equal(page.dialog.alerts().length,1);
  // Refused for now only: the lost attempt may have made the member.
  page.answer(json({},429));
  await page.press('Confirm membership');
  assert.deepEqual(page.dialog.alerts(),['Too many requests. Wait a minute and try again.']);
  assert.deepEqual(page.saved().open,kept);
  page.answer(json({ok:true}));
  await page.press('Confirm membership');
  assert.deepEqual(page.sent.map(x=>x.headers.Authorization),Array(4).fill('Bearer '+kept.key));
  assert.deepEqual(page.saved().open,{title:'Open League',key:kept.key});

  const refused=await circlesPage(t);
  await refused.open();
  refused.press('Join Open League');
  refused.answer(json({error:'Alias or membership already in use'},409));
  await refused.press('Confirm membership');
  assert.deepEqual(refused.dialog.alerts(),['That nickname is taken here, or the invitation has expired or is used up.']);
  assert.deepEqual(refused.saved(),{});
});

test('A key that Open League does not know as a member is not shown as one',async t=>{
  const stranger=json({title:'Open League',minimum:20,members:7,limited:true,groups:[]});
  // Saved for a join that never arrived: nothing to keep, and joining is offered again.
  const unsent=await circlesPage(t,{rooms:{open:{title:'Open League',key:'k',pending:true}}});
  unsent.answer(stranger);
  await unsent.open();
  assert.deepEqual(unsent.saved(),{});
  // A member the operator took off the board: the key stays until the reader gives it up.
  const removed=await circlesPage(t,{rooms:{open:{title:'Open League',key:'k'}}});
  removed.answer(stranger);
  await removed.open();
  assert.match(removed.root.alerts()[0],/not a member/);
  assert.ok(removed.root.find('Forget local key'));
  assert.equal(removed.root.find('Review my score'),undefined);
  assert.deepEqual(removed.saved(),{open:{title:'Open League',key:'k'}});
});

test('An invitation outside its limits is stopped on the page',async t=>{
  const page=await circlesPage(t,{rooms:{['a'.repeat(32)]:{title:'Alpha',key:'k'}}});
  page.answer(json({title:'Alpha',alias:'Sun',admin:true,limited:true,minimum:3,members:1,remaining:0,expires:0,roster:['Sun']}));
  await page.open();
  page.press('New invitation');
  page.sent.length=0;
  for(const [days,uses] of [['0','10'],['31','10'],['1.5','10'],['7','501'],['','10']]){
    const [d,u]=page.dialog.querySelectorAll('input');
    d.value=days;u.value=uses;
    await page.press('Generate');
    assert.deepEqual(page.dialog.alerts(),['Use 1 to 30 days and 1 to 500 uses, in whole numbers.']);
  }
  assert.equal(page.sent.length,0);
});

test('Two-score circles show the threshold, send the preview, and draw both ranks',async t=>{
  const id='a'.repeat(32);
  const page=await circlesPage(t,{rooms:{[id]:{title:'Alpha',key:'k'}}});
  const info={title:'Alpha',alias:'Sun',members:2,scoreMinimum:2,minimum:2,listed:true};
  page.answer(json({...info,limited:true,size:1}));
  await page.open();
  assert.ok(page.root.find('1 / 2'));
  page.press('Review my score');
  assert.ok(page.dialog.find('Members can see your alias and rounded total once two members submit for the same period.'));
  assert.ok(page.dialog.find('Circle totals are public at three scores.'));
  const preview=JSON.parse(page.dialog.querySelectorAll('pre')[0].textContent);
  assert.equal(preview.minimum,2);
  assert.equal(preview.history,undefined);
  assert.equal(page.sent.length,1);
  page.answer(json({...info,size:2,models:[],agents:[],humans:[{name:'Sun',thousands:5000},{name:'Earth',thousands:2500}]}));
  await page.press('Submit only to this board');
  assert.deepEqual(JSON.parse(page.sent[1].body),preview);
  assert.deepEqual(page.boards[0].map(x=>[x.name,x.self]),[['Sun',true],['Earth',false]]);
  page.press('Models');
  assert.ok(page.root.find('Each model or tool needs three contributors.'));
  page.answer(json({...info,limited:true,minimum:3,size:2}));
  await page.open();
  assert.ok(page.root.find('2 / 3'));
  assert.ok(page.root.find('Older scores need three entries. Resubmit them with the latest app to rank with two.'));
  page.press('Review my score');
  assert.equal(JSON.parse(page.dialog.querySelectorAll('pre')[0].textContent).minimum,2);
});

test('A score names only models that every version of the service takes',async t=>{
  const page=await circlesPage(t,{rooms:{['a'.repeat(32)]:{title:'Alpha',key:'k'}},
    models:[{name:'gpt-6-luna',value:2000900},{name:'gpt-5.5',value:1000000},{name:'gemini-4-carbon',value:999400},{name:'other',value:999700}]});
  page.answer(json({title:'Alpha',alias:'Sun',limited:true,minimum:3,size:1,members:2}));
  await page.open();
  page.press('Review my score');
  const details=page.dialog.querySelectorAll('input').at(-1);
  details.checked=true;
  details.onchange();
  const {thousands,models}=JSON.parse(page.dialog.querySelectorAll('pre')[0].textContent);
  assert.deepEqual([thousands,models],[5000,{other:4000,'gpt-5.5':1000}]);
});

test('Older services and Open League keep their exact score format',async t=>{
  const id='a'.repeat(32);
  const page=await circlesPage(t,{rooms:{[id]:{title:'Alpha',key:'k'},open:{title:'Open League',key:'o'}}});
  page.answer(json({title:'Alpha',alias:'Sun',limited:true,minimum:3,size:1,members:2}));
  await page.open();
  page.press('Review my score');
  assert.ok(page.dialog.find('Members see your alias and rounded score at 3 entries.'));
  const preview=()=>JSON.parse(page.dialog.querySelectorAll('pre')[0].textContent);
  assert.deepEqual(Object.keys(preview()).sort(),['agents','models','period','thousands']);
  page.answer(json({title:'Open League',alias:'Sun',limited:true,minimum:20,size:1,members:2}));
  await page.root.querySelectorAll('button').find(x=>x.dataset.room==='open').onclick();
  page.press('Review my score');
  assert.equal(preview().minimum,undefined);
  assert.ok(page.dialog.find('Public alias and rounded total at 20 entries.'));
});

test('A board below its minimum counts scores, not members, and confirms the reader\'s own',async t=>{
  const waiting={title:'Alpha',alias:'Sun',limited:true,minimum:3,members:1,size:1,thousands:41};
  const page=await circlesPage(t,{rooms:{['a'.repeat(32)]:{title:'Alpha',key:'k'}}});
  page.answer(json(waiting));
  await page.open();
  const texts=()=>page.root.all().map(x=>x.text);
  assert.ok(texts().includes('1 member'));
  assert.ok(texts().includes('1 / 3'));
  assert.deepEqual(page.root.querySelectorAll('meter').map(x=>[x.value,x.max]),[[1,3]]);
  assert.ok(texts().includes('Your score has arrived · 41000'));
  page.answer(json({...waiting,members:4,size:2,thousands:null}));
  await page.open();
  assert.ok(texts().includes('4 members'));
  assert.ok(texts().includes('No score from you for this period yet.'));
});

test('Removing a member tells the owner that the invitation goes too, and forgets its link',async t=>{
  const id='a'.repeat(32);
  const page=await circlesPage(t,{rooms:{[id]:{title:'Alpha',key:'k',inviteUrl:'https://league.example/join#'+id+'.'+'c'.repeat(64)}}});
  page.answer(json({title:'Alpha',alias:'Sun',admin:true,limited:true,minimum:3,members:2,size:0,thousands:null,
    remaining:3,expires:Date.now()+86400000,roster:['Sun','Mars']}));
  await page.open();
  page.press('Remove member');
  assert.ok(page.dialog.all().some(x=>/invitation is revoked as well/.test(x.text)));
  await page.press('Confirm once');
  assert.deepEqual(page.saved()[id],{title:'Alpha',key:'k'});
});

test('New invitations carry the new address, and an open one from before is shown with it',async t=>{
  const id='a'.repeat(32),code=id+'.'+'c'.repeat(64);
  const former='https://league-api.sailinglabs.ai/join#'+code;
  const page=await circlesPage(t,{rooms:{[id]:{title:'Alpha',key:'k',inviteUrl:former}}});
  page.answer(json({title:'Alpha',alias:'Sun',admin:true,limited:true,minimum:3,members:2,size:0,thousands:null,
    remaining:3,expires:Date.now()+86400000,roster:['Sun','Mars']}));
  await page.open();
  assert.ok(page.root.all().some(x=>x.text===INVITATIONS+'#'+code));
  assert.ok(!page.root.all().some(x=>x.text?.includes('sailinglabs')));
  assert.equal(page.saved()[id].inviteUrl,former);
  assert.ok(page.sent.length>0&&page.sent.every(x=>new URL(x.url).origin===API));
  page.press('New invitation');
  for(const input of page.dialog.querySelectorAll('input'))input.checkValidity=()=>true;
  await page.press('Generate').catch(()=>{}); // The card needs a real canvas.
  assert.match(page.saved()[id].inviteUrl,new RegExp('^'+INVITATIONS.replaceAll('.','\\.')+'#'+id+'\\.[a-f0-9]{64}$'));
});

test('A circle without a name is refused with the rule for names',async t=>{
  const page=await circlesPage(t);
  await page.open();
  page.press('Create circle');
  await page.press('Create circle');
  assert.match(page.dialog.alerts()[0],/^The circle name takes 1–24/);
  assert.equal(page.sent.length,0);
});

test('A period that moves with the date says that its board starts empty every day',async t=>{
  const note=/new, empty board every UTC day/;
  const moving=await circlesPage(t,{range:'thirty'});
  await moving.open();
  assert.ok(moving.root.all().some(x=>note.test(x.text)));
  const fixed=await circlesPage(t,{range:'previous'});
  await fixed.open();
  assert.ok(!fixed.root.all().some(x=>note.test(x.text)));
});

test('A day lists each model of a tool once, however many sessions used it', () => {
  const row=(model,total,more)=>({date:'2026-05-01',source:'antigravity',model,total,...more});
  const lines=modelLines([row('gemini-4-neon',100,{device:'local'}),row('gemini-3.5-pro',900,{device:'local'}),
    row('gemini-4-neon',300,{device:'local'}),row('gemini-4-neon',50,{device:'Import 1'})]);
  assert.deepEqual(lines.map(x=>[x.model,x.device,x.total,x.rows.length]),
    [['gemini-3.5-pro','local',900,1],['gemini-4-neon','local',400,2],['gemini-4-neon','Import 1',50,1]]);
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

test('UTC splits keep exclusive public reasoning separate and local reasoning inside output',async()=>{
  const {breakdown,publicDays}=await import('../collector/league/atlas/atlas.mjs');
  const date='2026-02-28',range={start:date,end:date};
  const data=publicDays({contributions:[{date,totals:{tokens:100},tokenBreakdown:{input:10,output:15,cacheRead:60,cacheWrite:5,reasoning:10}}]});
  const rows=[{date,total:100,cache:60,write:5,output:25,reasoning:10},{date:'2026-03-01',total:999}];
  assert.deepEqual(breakdown(data.mix,range,100).parts,[10,15,60,5,10]);
  assert.deepEqual(breakdown(rows,range,100).parts,[10,15,60,5,10]);
  assert.equal(breakdown(rows,range,88),undefined);
  assert.equal(breakdown([{...rows[0],reasoning:30}],range,100),undefined);
  assert.equal(breakdown([{...rows[0],reasoning:null}],range,100).known,false);
});

test('Period achievements use observed UTC days and inclusive Titan threshold',async()=>{
  const {achievements}=await import('../collector/league/atlas/atlas.mjs');
  const days=[['2026-01-31',5000000000],['2026-02-01',4000000000],['2026-02-03',1000000000]];
  const scores=achievements({days,total:1e10,models:[{name:'other'}],agents:[]});
  assert.equal(scores.best,2);
  assert.equal(scores.peak,5e9);
  assert.deepEqual(scores.items[5],[1e10,1e10]);
  assert.equal(scores.items[1][0],0);
});

test('Device imports deduplicate mirrored sessions, reject inflated reasoning and strip device labels',async()=>{
  const {merge}=await import('../collector/league/stats.mjs');
  const row={date:'2025-01-01',key:'c'.repeat(32),model:'other',source:'codex',total:120,cache:60,output:20,write:0,reasoning:10};
  const report={version:1,rows:[row]};
  const result=merge([report,{version:1,rows:[{...row,device:'example'}]}]);
  assert.deepEqual(result.rows,[row]);
  assert.throws(()=>merge([{version:1,rows:[{...row,reasoning:21}]}]));
});

test('Trial comparison preserves uncovered days and does not impute zero',async()=>{
  const {pairedDays}=await import('../collector/league/atlas/atlas.mjs');
  const a={days:[['2026-01-01',10],['2026-01-02',44]]};
  const b={days:[['2026-01-02',20],['2026-01-04',51]]};
  assert.deepEqual(pairedDays(a,b),[
    {date:'2026-01-01',values:[10,undefined]},
    {date:'2026-01-02',values:[44,20]},
    {date:'2026-01-04',values:[undefined,51]}
  ]);
  assert.deepEqual(pairedDays({days:[]},{days:[]}),[]);
});

test('Snapshot preserves unnamed scores and competition ranks across ties',async()=>{
  const {snapshotRows}=await import('../collector/league/atlas/atlas.mjs');
  const rows=snapshotRows({names:['first'],scores:[120,80,80,40]});
  assert.deepEqual(rows.map(r=>r.place),[1,2,2,4]);
  assert.equal(rows[3].name,undefined);
  assert.equal(rows[3].value,40);
});

test('Public dates use client messages for placeholder zeros without double counting',async()=>{
  const {publicDays}=await import('../collector/league/atlas/atlas.mjs');
  const data=publicDays({contributions:[0,5].map((messages,i)=>({
    date:'2026-01-0'+(i+1),totals:{tokens:100,messages},clients:[{messages:2},{messages:1}]
  }))});
  assert.deepEqual(data.mix.map(d=>d.messages),[3,5]);
});

test('Public profiles preserve rich Tokscale stats, providers, MCP servers and devices',async()=>{
  const {publicDays}=await import('../collector/league/atlas/atlas.mjs');
  const data=publicDays({
    user:{username:'19h',displayName:'Kenan',avatarId:'280212',createdAt:'2026-11-17T00:00:00Z',rank:2},
    stats:{totalTokens:5600,totalCost:12.5,inputTokens:100,outputTokens:200,cacheReadTokens:5000,cacheWriteTokens:300,reasoningTokens:0,activeDays:10,sessionCount:40,submissionCount:5},
    clients:['claude','codex'],
    models:['claude-opus-5-6'],
    mcpServers:['browse'],
    modelUsage:[{model:'claude-opus-5-6',tokens:5600,cost:12.5,percentage:100}],
    devices:[{displayName:'Unnamed device',totalTokens:5600,totalCost:12.5,activeDays:10}],
    contributions:[{date:'2026-12-23',totals:{tokens:5600,cost:12.5,messages:12},tokenBreakdown:{input:100,output:200,cacheRead:5000,cacheWrite:300,reasoning:0},clients:[{client:'claude',models:{'claude-opus-5-6':{tokens:5600,cost:12.5,messages:12,input:100,output:200,cacheRead:5000,cacheWrite:300,reasoning:0}}}]}],
  });
  assert.equal(data.avatarId,'280212');
  assert.equal(data.stats.totalCost,12.5);
  assert.deepEqual(data.clients,['claude','codex']);
  assert.deepEqual(data.mcpServers,['browse']);
  assert.equal(data.devices.length,1);
});

test('Circles tolerates corrupted localStorage and malformed preview responses without crashing',async t=>{
  const {manage}=await import('../collector/league/atlas/circles.mjs');
  for(const corrupt of ['null','[]','{"bad-id":{"key":"k"},"open":null,"open2":{"key":123}}','{broken']){
    const store=new Map([['league/circles/v1',corrupt]]);
    globalThis.localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
    const root=new Piece('main');
    const el=(parent,tag,text,cls)=>{const piece=new Piece(tag,text);piece.className=cls;parent.append(piece);return piece;};
    manage({root,el,div:(p,c)=>el(p,'div',undefined,c),
      btn:(p,text,click,cls)=>Object.assign(el(p,'button',text,cls),{onclick:click}),
      select:(p,items,value)=>Object.assign(el(p,'select'),{value}),
      modal:title=>new Piece('dialog',title),close(){},hero(){},render(){},valid:()=>true,member(){},
      t:english=>english,single:count=>count===1,num:String,standings(){},
      r:rangeFor('month',Date.now()),stats:{total:5e6,days:[],models:[],agents:[]},partial:false});
    assert.deepEqual(JSON.parse(store.get('league/circles/v1')),{});
    delete globalThis.localStorage;
  }
  const page=await circlesPage(t);
  await page.open();
  page.press('Join by invitation');
  const [input]=page.dialog.querySelectorAll('input');
  input.value='https://league-api.sailinglabs.ai/join#'+'a'.repeat(32)+'.'+'b'.repeat(64);
  page.answer(json({title:'Alpha',listed:false,expires:NaN}));
  await page.press('Preview · send code only');
  assert.deepEqual(page.dialog.alerts(),['This invitation has expired or is not valid.']);
});

test('publicDays and audit graph reject impossible dates, null costs and prototype-named sources cleanly',async()=>{
  const {publicDays,parseAuditGraph,auditRows}=await import('../collector/league/atlas/atlas.mjs');
  assert.throws(()=>publicDays({contributions:[{date:'2026-99-99',totals:{tokens:10}}]}));
  const parsed=publicDays({contributions:[{
    date:'2026-02-28',
    totals:{tokens:100,cost:null,messages:'5'},
    clients:[{client:'codex',models:{'gpt-5.4':{tokens:100,cost:Infinity}}}],
  }]});
  assert.equal(parsed.mix[0].cost,undefined);
  assert.equal(parsed.mix[0].messages,undefined);
  assert.equal(parsed.rows[0].cost,undefined);
  assert.throws(()=>parseAuditGraph({meta:{},summary:{totalTokens:1},contributions:[null]}),/date/);
  assert.throws(()=>parseAuditGraph({meta:{},summary:{totalTokens:1},contributions:[{date:'2026-99-99',clients:[],totals:{tokens:0}}]}),/date/);
  const audited=auditRows([{date:'2026-02-28',source:'toString',total:10}],null,{start:'2026-02-01',end:'2026-02-28'});
  assert.equal(audited.list.length,0);
});
