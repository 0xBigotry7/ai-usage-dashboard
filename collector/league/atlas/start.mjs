import {mount} from './atlas.mjs';
import * as service from './circles.mjs';
const db=await fetch('./catalog.json',{cache:'no-store'}).then(r=>r.json());
// The public standings as the collector has them now. It downloads them once a day
// after its user has agreed to that, which may end while this page is open: ask
// again, often while it is busy, and redraw on a change.
let standings={boards:[],busy:true,pending:true},redraw,timer;
const version=state=>JSON.stringify([state.enabled,state.undecided,state.busy,state.boards.map(b=>[b.period,b.fetched])]);
async function follow(action){
  clearTimeout(timer);
  let wait=60000;
  try {
    const res=await fetch('../tokscale/'+action,{method:'POST',credentials:'omit',headers:{'X-League-Local':'scan'}});
    if(res.ok){
      const next=await res.json();
      const changed=version(next)!==version(standings) || standings.pending;
      standings=next;
      if(changed)redraw?.(standings);
      if(next.busy)wait=2000;
    }
  } catch { /* Local catalog remains available. */ }
  if(standings.pending){
    standings={boards:[],busy:false};
    redraw?.(standings);
  }
  timer=setTimeout(follow,wait,'status');
}
// Standings are independent of the user's local counters.
void follow('status');
// Reading logs belongs to whatever holds the choice of tools: the report page,
// or the Mac app, which says so when it can open its own from here.
const native=window.webkit?.messageHandlers?.atlas;
function refreshLocal(){
  if(native)native.postMessage('circle-refresh');
  else if(window.parent!==window)window.parent.postMessage('league-circle-refresh',location.origin);
}
function readLogs(){
  if(native)native.postMessage('read');
  else if(window.parent===window)window.open('../','_self');
  // A statement, never the value of an arrow function: Safari drops the caller
  // of a call in tail position, and the message then comes from no known frame.
  else window.parent.postMessage('league-read',location.origin);
  return undefined;
}
// Only the owning client knows which sources and retention mode were
// selected. A preview is display-only and never replaces a completed scan.
let current, saved, selection;
function display(){
  const provisional = current.loading && !current.rows.length;
  const input = {...current,
    // Do not flash one fast source while the last complete report is in flight.
    previewRows:provisional && !selection?.pending ? (saved?.rows ?? current.previewRows ?? []) : [],
    previewDates:provisional ? (saved?.retainedDates ?? []) : [],
    previewPartial:provisional && saved?.savedPartial === true,
    previewSaved:provisional && !!saved};
  if(redraw)return redraw(standings,input);
  redraw=mount({...input,circleHost:{native,refresh:refreshLocal},readLogs:!input.native||input.opensReading?readLogs:undefined,boards:standings.boards,downloads:standings,download:follow},db,service);
}
async function preview(request){
  try {
    const response=await fetch('../preview',{method:'POST',credentials:'omit',redirect:'error',
      headers:{'X-League-Local':'scan','X-League-Retain':'local',
        'X-League-Sources':request.sources,...(request.all?{'X-League-History':'all'}:{})}});
    if(!response.ok)return;
    const {rows,retainedDates,savedPartial}=await response.json();
    if(request!==selection || !Array.isArray(rows) || !rows.length)return;
    saved={rows,retainedDates,savedPartial};
  } catch { /* The regular scan is already in progress. */ }
  finally {
    if(request===selection){
      request.pending=false;
      if(saved || current.previewRows?.length)display();
    }
  }
}
window.atlasReceive=input=>{
  current=input;
  const sources=input.loading && !input.rows.length && !input.card && input.previewSources?.join(',');
  const all=input.previewAll===true;
  if(!sources){
    selection=saved=undefined;
  }else if(selection?.sources!==sources || selection.all!==all){
    saved=undefined;
    selection={sources,all,pending:true};
    void preview(selection);
  }
  display();
};
if (window.parent!==window) {
  window.parent.postMessage('league-ready',location.origin);
} else if (native) {
  native.postMessage('ready');
} else {
  window.atlasReceive({rows:[]});
}
