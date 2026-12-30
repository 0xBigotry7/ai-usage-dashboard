import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isLive, liveScores, liveSender, overview, serialize,
} from '../collector/league/atlas/circle-live.mjs';

const date='2026-03-13',month='2026-03',now=Date.parse(date+'T12:00:00Z');
const id='a'.repeat(32),second='b'.repeat(32),key='c'.repeat(64);
const member={live:true,key};
const counts=(today=1000)=>({date,today,month:today+5000});
const ack=({scores})=>({ok:true,accepted:scores.map(x=>x.period),skipped:[],manual:[]});

// Stand in for browser tabs, without a real Web Lock, clock, storage or network.
function browser(t,locks){
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks}});
  t.after(()=>{
    if(descriptor)Object.defineProperty(globalThis,'navigator',descriptor);
    else delete globalThis.navigator;
  });
}
function client(t,options={}){
  browser(t,options.locks);
  const requests=[],rooms={[id]:{...member}};
  let clock=now,enabled=true;
  const sender=liveSender({
    rooms:()=>rooms,now:()=>clock,allowed:()=>enabled,
    async send(room,credential,body,signal,current){
      requests.push({room,credential,body,signal,current});
      return options.respond?options.respond(body,requests.length):ack(body);
    },
  });
  t.after(()=>sender.stop());
  return {...sender,rooms,requests,advance:ms=>{clock+=ms;},allow:value=>{enabled=value;}};
}

test('Overview accepts only fresh UTC device totals, with partial coverage and no detail',async t=>{
  t.mock.method(Date,'now',()=>now);
  const sample={date,today:91,month:1703,partial:true,at:now};
  let result=Response.json({...sample,rows:[{model:'ignored'}]});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'../overview');
    assert.equal(options.method,'POST');
    assert.equal(options.body,undefined);
    assert.equal(options.headers['X-League-Local'],'scan');
    return result;
  });
  assert.deepEqual(await overview(),sample);
  for(const change of [
    {date:'2026-03-12'},{today:9999},{month:-1},{today:'1'},{partial:undefined},
    {at:now-90001},{at:now+5001},{at:null},{at:NaN}
  ]){
    result=Response.json({...sample,...change});
    assert.equal(await overview(),undefined);
  }
  result=new Response(null,{status:204});
  assert.equal(await overview(),undefined);
  result=new Response(null,{status:403});
  await assert.rejects(overview(),{policy:true});
});

test('Exact live reports include sub-thousand and zero totals and reject inconsistent readings',()=>{
  assert.deepEqual(liveScores(counts(999),now),[{period:date,tokens:999},{period:month,tokens:5999}]);
  assert.deepEqual(liveScores({date,today:0,month:0},now),[{period:date,tokens:0},{period:month,tokens:0}]);
  for(const change of [
    {date:'2026-03-12'},{month:999},{today:-1},{month:1e13+1},{today:'1000'},{month:1.5}
  ])assert.equal(liveScores({...counts(),...change},now),undefined);
  for(const invalid of [undefined,{}, {key},{key,live:1},{...member,pending:true},
    {...member,key:'bad'},{...member,key:[key]}])assert.equal(isLive(id,invalid),false);
  for(const invalid of ['open','',id+'1',id.toUpperCase()])assert.equal(isLive(invalid,member),false);
});

test('Only enabled private memberships send totals, once per exact value and credential',async t=>{
  const c=client(t);
  Object.assign(c.rooms,{open:member,[second]:{key},['f'.repeat(32)]:{...member,pending:true}});
  await c.update();
  assert.equal(c.status(id).phase,'waiting');
  c.allow(false);
  await c.update(counts());
  assert.equal(c.requests.length,0);
  c.allow(true);
  await c.update({...counts(),history:{[date]:1},models:{other:6},agents:{codex:6}});
  await c.update(counts(1000));
  assert.equal(c.requests.length,1);
  assert.deepEqual(c.requests[0].body,{scores:[{period:date,tokens:1000},{period:month,tokens:6000}]});
  assert.equal(c.requests[0].room,id);
  assert.equal(c.requests[0].credential,key);
  assert.equal(c.status(id).phase,'synced');
  c.rooms[id]={...member,key:'d'.repeat(64)};
  await c.update(counts());
  assert.equal(c.requests[1].credential,c.rooms[id].key);
  c.rooms[id].live=false;
  await c.update(counts(5000));
  assert.deepEqual(c.status(id),{});
  assert.equal(c.requests.length,2);
  c.rooms[id].live=true;
  await c.update(counts());
  assert.equal(c.requests.length,3);
});

test('While one update is in flight only the newest completed scan is retained',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const c=client(t,{async respond(body,n){
    if(n===1){started.resolve();await release.promise;}
    return ack(body);
  }});
  const pending=c.update(counts());
  await started.promise;
  const middle=c.update(counts(2000)),last=c.update(counts(3000));
  assert.equal(c.requests.length,1);
  release.resolve();
  await Promise.all([pending,middle,last]);
  assert.deepEqual(c.requests.map(x=>x.body.scores[0].tokens),[1000,3000]);
  await c.update(counts(3000));
  assert.equal(c.requests.length,2);
});

test('A fresh scan supersedes a writer waiting for the shared lock',async t=>{
  const held=[],started=Promise.withResolvers(),release=Promise.withResolvers();
  const c=client(t,{locks:{async request(name,action){
    held.push(name);
    started.resolve();
    await release.promise;
    return action();
  }}});
  const pending=c.update(counts());
  await started.promise;
  const latest=c.update(counts(3000));
  release.resolve();
  await Promise.all([pending,latest]);
  assert.deepEqual(c.requests.map(x=>x.body.scores[0].tokens),[3000]);
  assert.equal(await serialize(id,()=>42),42);
  assert.ok(held.length>=2 && held.every(name=>name==='burnboard/live/'+id));
});

test('A withdrawal waits for a dispatched update and turning off the circle blocks the queue',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const order=[],tails=new Map();
  const locks={request(name,action){
    const task=(tails.get(name)??Promise.resolve()).then(action);
    tails.set(name,task);
    return task;
  }};
  const c=client(t,{locks,async respond(body){
    order.push('start');
    started.resolve();
    await release.promise;
    order.push('finish');
    return ack(body);
  }});
  const pending=c.update(counts());
  await started.promise;
  const queued=c.update(counts(5000));
  c.rooms[id].live=false;
  c.forget(id);
  const withdrawal=serialize(id,()=>order.push('withdraw'));
  assert.equal(c.requests[0].current(),false);
  release.resolve();
  await Promise.all([pending,queued,withdrawal]);
  assert.deepEqual(order,['start','finish','withdraw']);
  assert.equal(c.requests.length,1);
  assert.deepEqual(c.status(id),{});
});

test('An update rechecks privacy, credential and UTC date after acquiring its lock',async t=>{
  let change;
  const c=client(t,{locks:{request(_,action){change();return action();}}});
  change=()=>c.allow(false);
  await c.update(counts());
  c.allow(true);
  change=()=>{c.rooms[id]={...member,key:'d'.repeat(64)};};
  await c.update(counts());
  change=()=>{c.rooms[id].live=false;};
  await c.update(counts());
  c.rooms[id]={...member};
  change=()=>c.advance(86400000);
  await c.update(counts(0));
  assert.equal(c.requests.length,0);
});

test('Stopping aborts the request, ignores late receipts and cancels queued writes',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const c=client(t,{async respond(body){started.resolve();await release.promise;return ack(body);}});
  const pending=c.update(counts());
  await started.promise;
  const first=c.requests[0];
  assert.equal(first.current(),true);
  c.update(counts(4000));
  c.stop();
  assert.equal(first.signal.aborted,true);
  assert.equal(first.current(),false);
  release.resolve();
  await pending;
  await c.update(counts(5000));
  assert.equal(c.requests.length,1);
  assert.notEqual(c.status(id).phase,'synced');
});

test('A policy block or incomplete receipt backs off without caching success or retrying manual scores',async t=>{
  const c=client(t,{respond(body,n){
    if(n===1)throw Object.assign(new Error(),{policy:true,status:403});
    if(n===2)return {accepted:[date],skipped:[]};
    return {ok:true,accepted:[date],skipped:[month],manual:[month]};
  }});
  await c.update(counts());
  assert.equal(c.status(id).phase,'offline');
  c.advance(14999);
  await c.update(counts());
  assert.equal(c.requests.length,1);
  c.advance(1);
  await c.update(counts());
  assert.equal(c.status(id).phase,'error');
  c.advance(29999);
  await c.update(counts());
  assert.equal(c.requests.length,2);
  c.advance(1);
  await c.update(counts());
  assert.deepEqual(c.status(id).manual,[month]);
  assert.deepEqual(c.status(id).skipped,[month]);
  await c.update(counts());
  assert.equal(c.requests.length,3);
});

test('One rate limit cools down all circles without dropping their next update',async t=>{
  const c=client(t,{respond(body,n){
    if(n===1)throw Object.assign(new Error(),{status:429});
    return ack(body);
  }});
  c.rooms[second]={...member,key:'e'.repeat(64)};
  await c.update(counts());
  c.advance(59999);
  await c.update(counts());
  assert.equal(c.requests.length,1);
  c.advance(1);
  await c.update(counts(5000));
  assert.deepEqual(c.requests.map(r=>r.room),[id,id,second]);
  assert.deepEqual(c.requests.map(r=>r.body.scores[0].tokens),[1000,5000,5000]);
});

test('A denied cross-window lock never falls back to an uncoordinated write',async t=>{
  const c=client(t,{locks:{async request(){throw new Error('unavailable');}}});
  await c.update(counts());
  assert.equal(c.requests.length,0);
  assert.equal(c.status(id).phase,'error');
});
