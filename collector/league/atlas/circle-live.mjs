import { day } from '../stats.mjs';

// Only the collector can supply the two device totals. Historical reports,
// imports, previews and individual rows never enter this path.
export function liveScores(counts,now=Date.now()){
  if(!counts || counts.date!==day(now))return;
  const {date,today,month}=counts;
  if(![today,month].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=1e13) || today>month)return;
  return [{period:date,tokens:today},{period:date.slice(0,7),tokens:month}];
}

export async function overview(){
  const response=await fetch('../overview',{method:'POST',headers:{'X-League-Local':'scan'},
    cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(5000)});
  if(response.status===204)return;
  if(!response.ok)throw Object.assign(Error('Overview unavailable'),{policy:response.status===403});
  const data=await response.json();
  const now=Date.now();
  if(!liveScores(data,now) || !Number.isSafeInteger(data.at) || data.at>now+5000 ||
     now-data.at>90000 || day(data.at)!==data.date || typeof data.partial!=='boolean')return;
  const {date,today,month,partial,at}=data;
  return {date,today,month,partial,at};
}

export const isLive=(id,room)=>/^[a-f0-9]{32}$/.test(id) && room?.live===true &&
  !room.pending && typeof room.key==='string' && /^[a-f0-9]{64}$/.test(room.key);

// One writer per origin and circle, including a second tab or a menu-bar
// refresh. A withdrawal waits for an already dispatched update to finish.
export function serialize(id,action){
  const locks=globalThis.navigator?.locks;
  return locks ? locks.request('burnboard/live/'+id,action) : action();
}

// Queue just the latest complete reading. Keep receipts in memory only.
// Server writes are idempotent across reloads and refuse older reports.
export function liveSender({rooms, send, changed=()=>{}, now=Date.now, allowed=()=>true}){
  const receipts=new Map(), states=new Map();
  let running, queued, blockedUntil=0, stopped=false;
  const abort=new AbortController();
  const status=id=>states.get(id)??{};
  const mark=(id,state)=>{
    states.set(id,state);
    changed(id,state);
  };
  async function publish(id,room,scores,date){
    const signature=JSON.stringify(scores);
    const current=()=>!stopped && allowed() && isLive(id,rooms()[id]) &&
      rooms()[id].key===room.key && day(now())===date;
    if(!current())return;
    const prev=receipts.get(id);
    if(prev?.signature===signature && prev.key===room.key){
      if(status(id).phase!=='synced')mark(id,prev.result);
      return;
    }
    const last=status(id);
    if(now()<blockedUntil || now()<last.retryAt)return;
    mark(id,{phase:'sending'});
    try{
      const result=await send(id,room.key,{scores},abort.signal,current);
      if(!current())return;
      if(result?.ok!==true || !Array.isArray(result.accepted) || !Array.isArray(result?.skipped) ||
        !scores.every(x=>result.accepted.includes(x.period)||result.skipped.includes(x.period)))throw Error();
      const state={phase:'synced',accepted:result.accepted,skipped:result.skipped,manual:result.manual??[],at:now()};
      receipts.set(id,{signature,key:room.key,result:state});
      mark(id,state);
    }catch(e){
      if(stopped || !current())return;
      const failures=(last.failures??0)+1;
      if(e.status===429)blockedUntil=now()+60000;
      const retryAt=Math.max(blockedUntil,now()+Math.min(300000,15000*2**(failures-1)));
      mark(id,{phase:e.policy?'offline':'error',failures,retryAt});
    }
  }
  async function drain(){
    while(queued && !stopped){
      const {counts,reason}=queued;
      queued=undefined;
      const scores=liveScores(counts,now());
      const all=rooms();
      for(const id of states.keys())if(!isLive(id,all[id]))forget(id);
      for(const [id,room] of Object.entries(all)){
        if(stopped || queued || !allowed())break;
        if(!isLive(id,room))continue;
        if(!scores?.length){
          mark(id,{phase:reason});
          continue;
        }
        try{
          await serialize(id,()=>!queued && publish(id,room,scores,counts.date));
        }catch{
          // An unavailable origin lock must not turn a failed write into
          // an uncoordinated one racing a withdrawal in another window.
          if(!stopped)mark(id,{phase:'error',retryAt:now()+15000});
        }
      }
    }
  }
  function forget(id){
    receipts.delete(id);
    states.delete(id);
  }
  function update(counts,reason='waiting'){
    if(stopped)return Promise.resolve();
    queued={counts,reason};
    if(!running)running=Promise.resolve().then(drain).finally(()=>{
      running=undefined;
      if(queued && !stopped)return update(queued.counts);
    });
    return running;
  }
  return {status,update,forget,stop(){stopped=true;abort.abort();queued=undefined;}};
}
