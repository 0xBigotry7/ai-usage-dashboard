// Optional browser smoke test. Use PLAYWRIGHT_MODULE / CHROME_PATH as for
// render-medals.mjs. Only fixtures and repository assets can reach the page.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const folder = new URL('../collector/league/', import.meta.url);
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const origin = 'https://burnboard.invalid';
const now = new Date('2026-09-24T12:00Z');
const rows = Array.from({ length: 50 }, (_, i) => {
  const date = new Date(+now - i * 86400000).toISOString().slice(0, 10);
  const total = 210000 + (173921 * i) % 3457000;
  return { date, source: i % 3 ? 'codex' : 'kimi', model: i % 3 ? 'gpt-5.4' : 'kimi-k2.5',
    total, device: 'local', cache: Math.floor(total * .71), write: 0, output: Math.floor(total * .14) };
});
const users = Array.from({ length: 104 }, (_, i) => ({
  username: ['Luna', 'Sol', 'Nova', 'Orion'][i] ?? 'Pilot' + i,
  totalTokens: 126000000 - i * 1200000, totalCost: 380 - i * 3,
}));
const boards = ['2026-09-24', '2026-09', '2026-08'].map(period => ({
  period, fetched: +now, names: users.map(u => u.username), scores: users.map(u => u.totalTokens),
}));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined,
  args: ['--disable-background-networking', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'] });
try {
  for (const [width,height,theme] of [[1440,900,'dark'], [390,844,'light']]) {
    const ctx = await browser.newContext({ viewport: { width, height }, offline: true,
      serviceWorkers: 'block', locale: 'en-US', colorScheme: theme, timezoneId: 'UTC' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(now);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if(message.type()==='error') errors.push(message.text()); });
    const weekly = Promise.withResolvers();
    let enabled = true, retry = false;
    await ctx.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      requests.push(path);
      const json = data => route.fulfill({ json: data });
      if (url.origin === origin) {
        if (path === '/league/tokscale/status') return json({enabled, boards: enabled ? boards : []});
        if (path === '/league/network') return json({cloud:false,feeds:false});
        if (path === '/league/page/2026-09-21_2026-09-24/1' || path === '/league/page/2026-09-21_2026-09-24/2') {
          assert.equal(req.postData(), null);
          const n = Number(path.at(-1));
          if (n===1) await weekly.promise;
          if (n===2 && !retry) { retry=true; return json({}); }
          return json({period:'custom', sortBy:'tokens', users:users.slice((n-1)*100, n*100),
            pagination:{page:n, totalPages:2, totalUsers:users.length, limit:100}});
        }
        if (path === '/league/profile/Luna') return json({user:{displayName:'Luna',username:'Luna'},
          contributions:rows.map(row=>({date:row.date,totals:{tokens:row.total},
            clients:[{client:row.source,models:{[row.model]:{tokens:row.total}}}]}))});
        if (req.method()==='GET' && /^\/league\/(atlas\/)?[\w.-]+$/.test(path)) {
          const type = {html:'text/html',css:'text/css',webp:'image/webp',json:'application/json'}[path.split('.').pop()] ?? 'text/javascript';
          return route.fulfill({contentType:type,body:await readFile(new URL(path.slice(8),folder))});
        }
      }
      errors.push('Unexpected request '+path);
      return route.abort();
    });
    const snap = async key => {
      await page.evaluate(() => document.fonts.ready);
      if (out) await page.screenshot({path:join(out,width+'-'+key+'.png')});
      assert.ok(await page.evaluate(() => [document.documentElement,...document.querySelectorAll('dialog[open]')]
        .every(x=>x.scrollWidth<=x.clientWidth)), key+' overflows');
    };
    const by = (selector,name) => page.locator(selector).getByRole('button',{name,exact:true});
    const open = () => page.goto(origin+'/league/atlas/index.html');
    const publish = () => page.evaluate(rows=>window.atlasReceive({rows,scanned:true,language:'en',native:false}),rows);
    const tab = name => by('nav',name).click();
    const count = part => requests.filter(x=>x.includes(part)).length;
    await open();
    await publish();
    assert.deepEqual(await page.locator('nav button').allTextContents(),['My usage','Leaderboards','My circles']);
    assert.match(await page.locator('#hero').innerText(), /Local only/i);
    await by('.subtabs','Devices').click();
    assert.match(await page.locator('#view').innerText(), /contribute automatically/);
    await snap('local-device');
    await by('.subtabs','Overview').click();
    const combined = rows.map((x, i) => i === 1 ? { ...x, device: 'cloud' } : x);
    await page.evaluate(rows=>window.atlasReceive({rows,scanned:true,language:'en',native:false}),combined);
    assert.match(await page.locator('#hero').innerText(), /Synced usage/i);
    await snap('usage');
    await by('.subtabs','Devices').click();
    assert.match(await page.locator('#view').innerText(), /Synced devices/i);
    assert.doesNotMatch(await page.locator('#view').innerText(), /Only local usage/);
    await snap('devices');
    for (const label of ['History','Achievements','Devices','Overview']) await by('.subtabs',label).click();
    await page.locator('#scope select').selectOption('thirty');
    await tab('Leaderboards');
    assert.deepEqual(await page.locator('#scope button').allTextContents(),['Today','This week','This month','Last month']);
    for (const date of ['Today','Last month','This month']) {
      await by('#scope',date).click();
      await page.locator('button.person').first().waitFor();
    }
    assert.equal(count('/page/'),0);
    assert.match(await page.locator('#hero').innerText(), /Synced usage/i);
    await snap('month');
    const firstPage = page.waitForRequest('**/page/**');
    await by('#scope','This week').click();
    await firstPage;
    await publish();
    await by('#scope','This month').click();
    const failedPage = page.waitForResponse('**/page/*/2');
    weekly.resolve();
    await failedPage;
    await page.locator('input[type=search]').waitFor();
    assert.equal(await by('#scope','This month').getAttribute('aria-pressed'),'true');
    await by('#scope','This week').click();
    await by('#view','Refresh public standings').waitFor();
    assert.equal(count('/page/'),2);
    assert.equal(await page.locator('.scoreRow.mine').count(),0);
    assert.equal(await page.locator('#hero h1').textContent(),'—');
    await by('#view','Refresh public standings').click();
    const luna=page.locator('button.person').filter({hasText:'@Luna'});
    await luna.waitFor();
    assert.equal(count('/page/'),4);
    assert.equal(count('/profile/'),0);
    assert.equal(await page.locator('.scoreRow.mine').count(),1);
    const total = rows.filter(x => x.date >= '2026-09-21').reduce((sum,x) => sum+x.total,0);
    const place = 1+users.filter(x => x.totalTokens>total).length;
    const trial = '#'+place+' / '+(users.length+1);
    assert.equal(await page.locator('#hero h1').textContent(),trial);
    assert.equal(await page.locator('.standings .portrait').count(),20);
    await snap('week');
    await by('#view','Near me').click();
    assert.ok(await page.locator('.scoreRow.mine').isVisible());
    await by('#view','All ranks').click();
    await page.locator('input[type=search]').fill('Pilot103');
    await page.locator('button.person').filter({hasText:'@Pilot103'}).waitFor();
    await page.locator('input[type=search]').fill('');
    await luna.click();
    await by('.subtabs','History').click();
    assert.equal(await page.locator('#scope select').inputValue(),'week');
    await page.locator('#scope select').selectOption('all');
    await tab('‹ Back');
    await luna.click();
    await by('.subtabs','Overview').waitFor();
    assert.equal(count('/profile/'),1);
    await tab('‹ Back');
    await page.locator('.pager select').selectOption('5');
    await page.locator('button.person').filter({hasText:'@Pilot100'}).waitFor();
    assert.equal(count('/page/'),4);
    await by('#view','Models').click();
    await by('#view','Agents').click();
    await by('#view','Humans').click();
    await tab('My circles');
    await snap('circles');
    await tab('Leaderboards');
    await page.locator('button.person').filter({hasText:'@Pilot100'}).waitFor();
    await tab('My usage');
    assert.equal(await page.locator('#scope select').inputValue(),'thirty');
    await by('.subtabs','Model details').click();
    assert.equal(count('/catalog.json'),0);
    await by('#view','Model catalog').first().click();
    await page.locator('dialog[open] input[type=search]').waitFor();
    await snap('catalog');
    await page.keyboard.press('Escape');
    assert.equal(count('/catalog.json'),1);
    enabled=false;
    await page.evaluate(()=>localStorage.setItem('league-human-board','local'));
    await open();
    await publish();
    await tab('Leaderboards');
    await by('#scope','This week').click();
    await by('#view','Resume daily downloads').waitFor();
    assert.equal(count('/page/'),4);
    assert.deepEqual(errors,[]);
    console.log(width,height,theme,'passed');
    await ctx.close();
  }
} finally { await browser.close(); }
