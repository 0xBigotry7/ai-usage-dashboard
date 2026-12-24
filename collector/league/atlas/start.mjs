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
window.atlasReceive=input=>{redraw=mount({...input,boards:standings.boards,downloads:standings,refresh:()=>follow('refresh')},db,service);};
if (window.parent!==window) {
  window.parent.postMessage('league-ready',location.origin);
} else if (window.webkit?.messageHandlers?.atlas) {
  window.webkit.messageHandlers.atlas.postMessage('ready');
} else {
  window.atlasReceive({rows:[]});
}
