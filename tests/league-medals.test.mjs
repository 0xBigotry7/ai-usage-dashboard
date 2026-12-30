import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { awards } from '../collector/league/awards.mjs';
import { renderer } from '../collector/league/atlas/medal-renderer.mjs';
import { sculpture } from '../collector/league/atlas/medal-geometry.mjs';
import { drawMedal, foundational } from '../collector/league/medals.mjs';
import { tiers } from '../collector/league/card.mjs';

const ids = JSON.parse(await readFile(new URL('../collector/league/medals.json', import.meta.url)));

test('every badge and level has one unique set of curves within the turntable bounds', () => {
  const badges = awards().achievements.map(item => item.id);
  assert.equal(badges.length, 37);
  assert.deepEqual(ids, [...badges, ...tiers.map((_, i) => 'tier_' + (i + 1))]);
  assert.ok(ids.length <= 8 * 6);
  assert.deepEqual(foundational, ['ignition','polyglot','orbit','surge','momentum','titan']);
  const shapes = new Set();
  for (const id of ids) {
    const { curves, scale, ink } = sculpture(id);
    assert.ok(ink && curves.length > 1 && scale > 0, id);
    const hash = createHash('sha256');
    for (const path of curves) {
      assert.ok(path.length >= 9 && path.length % 3 === 0, id);
      assert.ok(path.every(Number.isFinite), id);
      for (let i=0; i<path.length; i+=3) {
        assert.ok(Math.hypot(path[i],path[i+1],path[i+2])*scale < .9, id);
      }
      hash.update(path);
    }
    const stamp = hash.digest('hex');
    assert.ok(!shapes.has(stamp), id);
    shapes.add(stamp);
  }
});

test('the inspector uses strokes only and returns to the initial projection', () => {
  let lines;
  const ctx = {
    clearRect(){ lines=[]; }, save(){}, restore(){}, scale(){}, translate(){},
    createLinearGradient(){ return {addColorStop(){}}; },
    beginPath(){}, closePath(){}, arc(){}, setLineDash(){}, moveTo(){},
    lineTo(x,y){ lines.push(x,y); },
    stroke(){
      assert.ok(this.globalAlpha > 0 && this.globalAlpha <= 1);
      assert.ok(this.lineWidth > 0 && this.lineWidth < .02);
    },
  };
  const view = renderer({width:384,height:384,getContext(type) {
    assert.equal(type,'2d');
    return ctx;
  }});
  for (const id of ids) {
    view.load(id);
    view.draw();
    const front=lines;
    view.draw(.6,-.5);
    assert.notDeepEqual(lines,front,id);
    assert.ok(lines.every(n=>Math.abs(n)<.9),id);
    view.draw();
    assert.deepEqual(lines,front,id);
  }
  view.dispose();
});

test('the transparent 8 × 6 sheet has square tiles and a bounded footprint', async () => {
  const bytes = await readFile(new URL('../collector/league/medals.webp', import.meta.url));
  assert.equal(bytes.toString('ascii',8,16), 'WEBPVP8X');
  assert.ok(bytes[20] & 0x10);
  const width = bytes.readUIntLE(24,3)+1, height = bytes.readUIntLE(27,3)+1;
  assert.equal(width / 8, height / 6);
  assert.ok(width / 8 >= 300 && width / 8 <= 512);
  assert.ok(bytes.length < 3 * 1024 * 1024);
});

test('early card export is synchronous and does not need a browser or a GPU', () => {
  const paths = [];
  const ctx = { save(){}, restore(){}, translate(){}, beginPath(){}, stroke(){},
    ellipse(...args) { paths.push(args); } };
  drawMedal(ctx,'ignition',50,50,88,true);
  assert.equal(paths.length,3);
});

test('one decode repaints only the latest request and keeps a badge fixed under filtering', async () => {
  const pending = Promise.withResolvers();
  const oldImage = globalThis.Image, previousFetch = globalThis.fetch;
  try {
    const { drawMedal, whenMedalsReady } = await import('../collector/league/medals.mjs?fixture');
    let reads = 0;
    globalThis.Image = class {
      naturalWidth = 3072;
      naturalHeight = 2304;
      decode() { return pending.promise; }
    };
    globalThis.fetch = async () => { reads++; return Response.json(ids); };
    const events = [], canvas = {}, ready = Promise.withResolvers();
    whenMedalsReady(canvas, () => events.push('outdated'));
    whenMedalsReady({ isConnected: false }, () => events.push('closed'));
    whenMedalsReady(canvas, () => { events.push('latest'); ready.resolve(); });
    pending.resolve();
    await ready.promise;
    assert.equal(reads,1);
    assert.deepEqual(events,['latest']);
    const positions = [];
    const ctx = { save(){}, restore(){}, translate(){}, drawImage(_,x,y) { positions.push([x,y]); } };
    for (const key of ['polyglot','ignition','polyglot']) drawMedal(ctx,key,0,0,88,true);
    assert.deepEqual(positions, [[768,1152],[0,0],[768,1152]]);
  } finally {
    if (oldImage === undefined) delete globalThis.Image;
    else globalThis.Image = oldImage;
    globalThis.fetch = previousFetch;
  }
});
