import {mount} from './atlas.mjs';
import * as service from './circles.mjs';
const db=await fetch('./catalog.json',{cache:'no-store'}).then(r=>r.json());
let boards=[];
try {
  const res=await fetch('../tokscale/status',{method:'POST',credentials:'omit',headers:{'X-League-Local':'scan'}});
  if(res.ok)boards=(await res.json()).boards;
} catch { /* Local catalog remains available. */ }
window.atlasReceive=input=>mount({...input,boards},db,service);
if (window.parent!==window) {
  window.parent.postMessage('league-ready',location.origin);
} else if (window.webkit?.messageHandlers?.atlas) {
  window.webkit.messageHandlers.atlas.postMessage('ready');
} else {
  window.atlasReceive({rows:[]});
}
