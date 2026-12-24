// Import only licensed data. Never execute upstream scripts or follow publisher URLs.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
const [base,rev]=process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(rev)) throw Error('Supply the content directory and full upstream revision');
const dest='collector/league/atlas';
const text=file=>readFileSync(join(base,file),'utf8');
const json=file=>JSON.parse(text(file+'.json'));
const notices=['LICENSE.md','third-party/models-dev/LICENSE','third-party/models-dev/README.md'].map(text).join('\n');
if (createHash('sha256').update(notices).digest('hex')!=='9b306f475016c5a1cc58ee0f2aaee21c8ff63fa1d88bb1cad581ad6c436e2274')
  throw Error('Data terms changed. Review all notices before updating.');
const catalog=json('benchmarks/models-dev');
const titles=new Map(catalog.models.map(m=>[m.modelKey,m.name]));
// Some sheets name a run only by its model key. It takes the catalog's name for
// that model, or the key. A run with neither cannot be shown or searched for.
const benchmarks=['epoch','lmarena'].flatMap(id=>{
  const {benchmarks,dataDate,fetchUrls}=json('benchmarks/'+id);
  return benchmarks.map(b=>({id:b.slug,name:b.sourceName,source:id,date:dataDate,urls:fetchUrls,
    results:b.results.filter(r=>Number.isFinite(r.score)).map(({name,modelKey,score,effort,agent,rank,mapping})=>
      ({name:name??titles.get(modelKey)??modelKey,modelKey,score,effort,agent,rank,mapping})).filter(r=>r.name)}));
});
const models=catalog.models.map(({name,modelKey,releaseDate,context,maxOutput,offerings,reasoning,toolCall,openWeights})=>
  ({name,modelKey,releaseDate,context,maxOutput,reasoning,toolCall,openWeights,offerings:offerings.map(({provider,input,output,cacheRead,cacheWrite})=>({provider,input,output,cacheRead,cacheWrite}))}));
if (!models.length || !benchmarks.length) throw Error('Unexpected empty import');
const credits='Data: Tokscale https://tokscale.ai · CC BY 4.0 https://creativecommons.org/licenses/by/4.0/\n'+
  'From https://github.com/junhoyeo/tokscale/tree/'+rev+'/packages/frontend/src/content\n'+
  'Model prices: models.dev (MIT). Benchmarks: Epoch AI and LMArena (CC BY 4.0), filtered to numeric scores of identified models. A run published without a name carries the catalog name or the key of its model. Provenance and dates in catalog.json. No Terminal-Bench feed, candidate inbox or user records.\n'+notices;
const data=JSON.stringify({rev,models,benchmarks,pricesAt:catalog.retrievedAt,credits});
if (Buffer.byteLength(data)>5000000) throw Error('Unexpected catalog size');
mkdirSync(dest,{recursive:true});
writeFileSync(join(dest,'catalog.json'),data+'\n');
writeFileSync(join(dest,'DATA-NOTICES.txt'),credits);
console.log({rev,models:models.length,benchmarks:benchmarks.length});
