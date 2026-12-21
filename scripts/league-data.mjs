// Import only licensed data. Never execute upstream scripts or follow publisher URLs.
import {readFileSync,writeFileSync,readdirSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
const [base,rev]=process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(rev)) throw Error('Supply the content directory and full upstream revision');
const dest='collector/league/atlas';
const text=file=>readFileSync(join(base,file),'utf8');
const json=file=>JSON.parse(text(file+'.json'));
const names=dir=>readdirSync(join(base,dir)).filter(n=>n.endsWith('.json')).sort().map(n=>join(dir,n.slice(0,-5)));
const notices=['LICENSE.md','third-party/models-dev/LICENSE','third-party/models-dev/README.md'].map(text).join('\n');
if (createHash('sha256').update(notices).digest('hex')!=='9b306f475016c5a1cc58ee0f2aaee21c8ff63fa1d88bb1cad581ad6c436e2274')
  throw Error('Data terms changed. Review all notices before updating.');
const unique=list=>[...new Map(list.map(x=>[x.id,x])).values()];
const orgFiles=names('capital').filter(f=>f.startsWith('capital/orgs')).map(json);
const orgs=unique(orgFiles.flatMap(x=>x.orgs)).map(({id,name,categories,status})=>({id,name,categories,status}));
const deals=names('capital/events').map(json);
const events=deals.map(({event:e})=>({
  id:e.id,title:e.title,date:e.date,summary:e.summary,kind:e.kind,status:e.status,
  parties:e.participants.map(p=>p.org),sources:e.sourceIds,
  amounts:e.amounts.map(({label,value,status,currency,basis,measure})=>({label,value,status,currency,basis,measure}))
})).sort((a,b)=>b.date.localeCompare(a.date));
const statements=names('capital/metrics').filter(f=>f.includes('statements')).map(json);
const metrics=statements.flatMap(x=>x.statements).map(({org,label,asOf,value,currency,basis,sourceId,status})=>
  ({org,label,asOf,value,currency,basis,sourceId,status}));
const capex=json('capital/metrics/capex');
const sources=Object.fromEntries([...orgFiles,...deals,...statements].flatMap(x=>x.sources).map(s=>[s.id,{url:s.url,publisher:s.publisher,date:s.publishedAt}]));
const catalog=json('benchmarks/models-dev');
const benchmarks=['epoch','lmarena'].flatMap(id=>{
  const {benchmarks,dataDate,fetchUrls}=json('benchmarks/'+id);
  return benchmarks.map(b=>({id:b.slug,name:b.sourceName,source:id,date:dataDate,urls:fetchUrls,
    results:b.results.filter(r=>Number.isFinite(r.score)).map(({name,modelKey,score,effort,agent,rank,mapping})=>
      ({name,modelKey,score,effort,agent,rank,mapping}))}));
});
const models=catalog.models.map(({name,modelKey,releaseDate,context,maxOutput,offerings,reasoning,toolCall,openWeights})=>
  ({name,modelKey,releaseDate,context,maxOutput,reasoning,toolCall,openWeights,offerings:offerings.map(({provider,input,output,cacheRead,cacheWrite})=>({provider,input,output,cacheRead,cacheWrite}))}));
if (!models.length || !events.length || !benchmarks.length || !orgs.length) throw Error('Unexpected empty import');
const credits='Data: Tokscale https://tokscale.ai · CC BY 4.0 https://creativecommons.org/licenses/by/4.0/\n'+
  'From https://github.com/junhoyeo/tokscale/tree/'+rev+'/packages/frontend/src/content\n'+
  'Selected and normalized capital events, organizations and metrics. Model prices: models.dev (MIT). Benchmarks: Epoch AI and LMArena (CC BY 4.0), filtered to numeric scores. Provenance and dates in catalog.json. No Terminal-Bench feed, candidate inbox or user records.\n'+notices;
const data=JSON.stringify({rev,models,benchmarks,events,orgs,metrics,capex,sources,pricesAt:catalog.retrievedAt,credits});
if (Buffer.byteLength(data)>5000000) throw Error('Unexpected catalog size');
mkdirSync(dest,{recursive:true});
writeFileSync(join(dest,'catalog.json'),data+'\n');
writeFileSync(join(dest,'DATA-NOTICES.txt'),credits);
console.log({rev,models:models.length,benchmarks:benchmarks.length,events:events.length,orgs:orgs.length,metrics:metrics.length});
