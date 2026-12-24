import {mount} from './atlas.mjs';
import * as service from './circles.mjs';
const db=await fetch('./catalog.json',{cache:'no-store'}).then(r=>r.json());
// The public standings as the collector has them now. A first visit starts their
// download, which ends after this page is drawn, and the collector fetches them
// again once a day: ask again, often while it is busy, and redraw on a change.
let standings={boards:[],busy:false},redraw,timer;
const version=state=>JSON.stringify([state.enabled,state.busy,state.boards.map(b=>[b.period,b.fetched])]);
async function follow(action){
  clearTimeout(timer);
  let wait=60000;
  try {
    const res=await fetch('../tokscale/'+action,{method:'POST',credentials:'omit',headers:{'X-League-Local':'scan'}});
    if(res.ok){
      const next=await res.json();
      const changed=version(next)!==version(standings);
      standings=next;
      if(changed)redraw?.(standings);
      if(next.busy)wait=2000;
    }
  } catch { /* Local catalog remains available. */ }
  timer=setTimeout(follow,wait,'status');
}
await follow('open');
// Reading logs belongs to whatever holds the choice of tools: the report page,
// or the Mac app, which says so when it can open its own from here.
const native=window.webkit?.messageHandlers?.atlas;
function readLogs(){
  if(native)native.postMessage('read');
  else if(window.parent===window)window.open('../','_self');
  // A statement, never the value of an arrow function: Safari drops the caller
  // of a call in tail position, and the message then comes from no known frame.
  else window.parent.postMessage('league-read',location.origin);
  return undefined;
}
window.atlasReceive=input=>{redraw=mount({...input,readLogs:!input.native||input.opensReading?readLogs:undefined,boards:standings.boards,downloads:standings,refresh:()=>follow('refresh')},db,service);};
if (window.parent!==window) {
  window.parent.postMessage('league-ready',location.origin);
} else if (native) {
  native.postMessage('ready');
} else {
  window.atlasReceive({rows:[]});
}
