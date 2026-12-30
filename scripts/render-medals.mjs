// Asset authoring only. Install Playwright separately or pass PLAYWRIGHT_MODULE
// and CHROME_PATH. Both are development-only dependencies.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = new URL('../collector/league/', import.meta.url);
const ids = JSON.parse(await readFile(new URL('medals.json',root)));
const side = 384, columns = 8, rows = 6;
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--disable-background-networking','--disable-sync'],
});
try {
  const page = await browser.newPage();
  const origin = 'http://medals.invalid';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if(url.origin!==origin) return route.abort();
    if(url.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><canvas></canvas>'});
    if(!['/medal-geometry.mjs','/medal-renderer.mjs'].includes(url.pathname)) return route.abort();
    return route.fulfill({path:fileURLToPath(new URL('atlas'+url.pathname,root)),contentType:'text/javascript'});
  });
  await page.goto(origin);
  await page.evaluate(async size => {
    const el = globalThis.document.querySelector('canvas');
    el.width=el.height=size;
    const {renderer}=await import('/medal-renderer.mjs');
    globalThis.engine=renderer(el);
  },side*2);
  const tiles = [];
  for (const [i,id] of ids.entries()){
    const png=await page.evaluate(key=>{
      globalThis.engine.load(key);
      globalThis.engine.draw();
      return globalThis.document.querySelector('canvas').toDataURL().split(',')[1];
    },id);
    const input=await sharp(Buffer.from(png,'base64')).resize(side,side).png().toBuffer();
    tiles.push({input,left:(i%columns)*side,top:Math.floor(i/columns)*side});
  }
  const bytes=await sharp({create:{width:side*columns,height:side*rows,channels:4,background:'#00000000'}})
    .composite(tiles).webp({quality:74,alphaQuality:65,smartSubsample:true,effort:5}).toBuffer();
  await writeFile(new URL('medals.webp',root),bytes);
  console.log('Rendered',tiles.length,'medallions in',bytes.length,'bytes.');
} finally {
  await browser.close();
}
