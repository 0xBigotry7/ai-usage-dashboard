// Names of models: which ones may leave the computer, and how a model with a later
// name stays in the row 'other', so that no version counts its tokens twice.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildExportFromCollector } from '../collector/exporter.mjs';
import { retainHistory } from '../collector/league/history.mjs';
import { createMonthReader } from '../collector/league/month.mjs';
import { ARCHIVED_MODEL_PRICING, BASELINE_MODEL_PRICING, MODEL_ALIASES } from '../collector/league/pricing-core.mjs';
import { lastReport, recordPart } from '../collector/league/report-cache.mjs';
import { scan } from '../collector/league/route.mjs';
import {
  day, isPart, laterNames, merge, modelBucket, partsOf, pieces, priceRow, publicName, rates, reportModel, summarize,
} from '../collector/league/stats.mjs';
import { titlesOf } from '../collector/league/titles.mjs';

const now = Date.now();
const today = day(now);
const key = '1'.repeat(32);
const sum = (rows, field = 'total') => rows.reduce((total, row) => total + (row[field] ?? 0), 0);
const other = (more = {}) => ({ date: today, source: 'codex', key, model: 'other', total: 1000, cache: 600, output: 100, write: 50, ...more });
const luna = (more = {}) => ({ model: 'gpt-6-luna', total: 700, cache: 500, output: 80, write: 20, ...more });

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), 'burnrings-names-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

// One Codex log for each model: `tokens` new input, of which a tenth is output.
async function codexLogs(home, models, tokens = 1_000_000) {
  const logs = join(home, '.codex', 'sessions');
  await mkdir(logs, { recursive: true });
  const usage = { input_tokens: tokens, cached_input_tokens: 0, output_tokens: tokens / 10, total_tokens: tokens * 1.1 };
  await Promise.all(models.map((model, i) => writeFile(join(logs, `rollout-${i}.jsonl`), [
    { type: 'session_meta', payload: { id: 'session-' + i, cwd: '/synthetic/secret-project' } },
    { type: 'turn_context', payload: { model } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } },
  ].map(line => JSON.stringify({ timestamp: new Date(now).toISOString(), ...line }) + '\n').join(''))));
}

test('The names that apps up to 1.5.1 know do not change', async () => {
  const code = (await readFile(new URL('../collector/league/stats.mjs', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const first = code.slice(code.indexOf('const published = ['), code.indexOf('// Public names from after that list'));
  assert.equal(createHash('sha256').update(first).digest('hex').slice(0, 16), 'f41dc5769235ee49',
    'A service up to 1.5.1 refuses a whole upload over a name that it does not know. Put a new name into laterNames instead.');
});

test('Each later name has a price, and older apps count it as "other"', () => {
  for (const name of laterNames) {
    assert.match(name, /^[a-z0-9.-]{1,50}$/);
    assert.equal(modelBucket(name), 'other', name);
    assert.equal(publicName(name), name);
    assert.ok(isPart('other:' + name), name);
    assert.ok(rates.has(name), name);
    assert.ok(priceRow(luna({ model: name, write: 0 })).costUsd >= 0, name);
  }
});

// Whoever adds a price decides here: the name goes into `laterNames`, or it
// stands in this list with the public name that it is reported under.
test('The priced names that do not leave the computer as they are', () => {
  const priced = new Set([...Object.keys(ARCHIVED_MODEL_PRICING), ...Object.keys(BASELINE_MODEL_PRICING), ...Object.keys(MODEL_ALIASES)]);
  const changed = Object.fromEntries([...priced].filter(name => publicName(name) !== name).map(name => [name, publicName(name)]));
  assert.deepEqual(changed, {
    'claude-haiku-4.5': 'claude-haiku-4-5',
    'claude-opus-4-6-thinking': 'claude-opus-4-6',
    'claude-opus-4.5': 'claude-opus-4-5',
    'claude-opus-4.6': 'claude-opus-4-6',
    'claude-opus-4.6-thinking': 'claude-opus-4-6',
    'claude-sonnet-4-6-high': 'claude-sonnet-4-6',
    'claude-sonnet-4.5': 'claude-sonnet-4-5',
    'claude-sonnet-4.6': 'claude-sonnet-4-6',
    'claude-sonnet-4.6-thinking': 'claude-sonnet-4-6',
    k3: 'kimi-k3',
    'k3-256k': 'kimi-k3',
    'k3.1-pro': 'kimi-k3.1-pro',
    'k3.1-pro-highspeed': 'kimi-k3.1-pro-highspeed',
    'k3.2-flash': 'kimi-k3.2-flash',
    'kimi-code/k3.1-pro': 'kimi-k3.1-pro',
    'kimi-code/k3.2-flash': 'kimi-k3.2-flash',
    'minimax/minimax-m3': 'minimax-m3',
    model_placeholder_m1: 'gemini-2.5-flash',
    model_placeholder_m18: 'gemini-3-pro',
    model_placeholder_m19: 'gemini-3-flash',
    model_placeholder_m2: 'gemini-2.5-pro',
    model_placeholder_m7: 'claude-sonnet-4-6',
    model_placeholder_m8: 'claude-opus-4-6',
    'zhipu/glm-5.2': 'glm-5.2',
    'zhipu/glm-5.3': 'glm-5.3',
  });
  // Each of them has the price of the name that stands for it.
  const price = name => {
    const { input, output, cacheRead, cacheWrite } = { ...ARCHIVED_MODEL_PRICING, ...BASELINE_MODEL_PRICING }[MODEL_ALIASES[name] ?? name];
    return [input, output, cacheRead, cacheWrite];
  };
  for (const [name, as] of Object.entries(changed)) assert.deepEqual(price(name), price(as), name);
});

test('What a tool writes around a public name is taken off', () => {
  for (const [raw, name] of Object.entries({
    'openai/gpt-6.3-astra': 'gpt-6.3-astra',
    'openai/gpt-6-luna': 'gpt-6-luna',
    'OpenAI/GPT-6-Luna': 'gpt-6-luna',
    'openrouter/anthropic/claude-sonnet-4.5': 'claude-sonnet-4-5',
    'anthropic/claude-opus-5.6': 'claude-opus-5-6',
    'claude-opus-5-6[1m]': 'claude-opus-5-6',
    'claude-sonnet-4-6-20260217[1m]': 'claude-sonnet-4-6',
    'gpt-6-luna-2026-11-12': 'gpt-6-luna',
    'gpt-5.6-terra-high': 'gpt-5.6-terra',
    'gpt-6.3-astra-xhigh': 'gpt-6.3-astra',
    'google/gemini-4-carbon': 'gemini-4-carbon',
    'gemini-4-neon-high': 'gemini-4-neon',
    'Gemini 4 Carbon (Medium)': 'gemini-4-carbon',
    'Gemini 3.1 Pro (High)': 'gemini-3.1-pro',
    'Claude Opus 4.6 (Thinking)': 'claude-opus-4-6',
    'kimi-code/kimi-for-coding': 'kimi-for-coding',
    'kimi-code/k3.1-pro': 'kimi-k3.1-pro',
    'moonshotai/kimi-k2.7-code': 'kimi-k2.7-code',
    'deepseek/deepseek-v4.1-flash': 'deepseek-v4.1-flash',
    'x-ai/grok-build-0.1': 'grok-build-0.1',
    'other:gpt-6-luna': 'gpt-6-luna',
  })) assert.equal(publicName(raw), name, raw);
});

test('The product names that Antigravity and Kimi write have a public name', () => {
  for (const name of ['Gemini 2.5 Flash', 'Gemini 2.5 Flash Lite', 'Gemini 2.5 Pro', 'Gemini 3 Flash', 'Gemini 3 Pro', 'Gemini 3.1 Pro',
    'Gemini 3.5 Flash', 'Gemini 3.5 Flash Lite', 'Gemini 4 Flash', 'Gemini 4 Pro', 'Claude Sonnet 4.5', 'Claude Sonnet 4.6', 'Claude Opus 4.5',
    'Claude Opus 4.6', 'Claude Haiku 4.5', 'Claude Opus 5', 'Kimi K2', 'Kimi K2.5', 'Kimi K3', 'Kimi K3.1 Pro', 'Kimi K3.2 Flash']) {
    for (const effort of ['', ' (Thinking)', ' (High)', ' (Medium)', ' (Low)']) assert.ok(publicName(name + effort), name + effort);
  }
});

test('Names that a company or a person made up stay "other"', () => {
  const made = ['gpt-6-luna-acme', 'mycorp/gpt-6', 'openai/mycorp/gpt-6', 'gemini-4-carbon-internal', 'kimi-k3-finetune-7',
    'ft:gpt-6-luna:acme::abc', 'gpt-other:6-luna', 'other:acme', 'other:other', 'other:', 'other', 'openai/', '[1m]', '-high',
    'constructor', '__proto__', 'toString', 'private-alias', 'GPT-OSS 120B (Medium)', 'gpt-6-luna/acme', 'gpt-6-luna\nacme', '', null, undefined, 7, {}];
  const around = [name => name + '-acme', name => 'acme-' + name, name => name + '-internal', name => name + '-finetune-7', name => name + '.acme',
    name => 'mycorp/' + name, name => 'openai/mycorp/' + name, name => 'openrouter/acme/' + name, name => `ft:${name}:acme::abc`,
    name => name + ':acme', name => name + ' acme', name => name + '-acme-high', name => name + '-acme[1m]', name => name + '-acme-2026-11-12',
    name => name + '(acme)', name => name + '_7', name => name + 'q'];
  for (const name of rates.keys()) made.push(...around.map(put => put(name)));
  for (const name of made) {
    assert.equal(publicName(name), null, String(name));
    assert.equal(reportModel(name), 'other', String(name));
    assert.equal(isPart('other:' + name), false, String(name));
  }
  for (const name of [...laterNames, 'gpt-5.5']) assert.equal(isPart(name), false, name);
  // The first list is a pattern. What it lets through as it stands must not grow
  // by a wrapper: then only an exact name of the price list counts.
  assert.equal(publicName('gpt-987654321-astra'), 'gpt-987654321-astra');
  for (const name of ['openai/gpt-987654321-astra', 'gpt-987654321-astra[1m]', 'gpt-987654321-astra-high', 'google/gemini-20261224-pro',
    'moonshotai/kimi-k4711', 'Gemini 4711 Pro (High)', 'anthropic/claude-opus-4711']) assert.equal(publicName(name), null, name);
});

test('A name for a part of a row adds no token', () => {
  const month = today.slice(0, 7);
  const total = (...files) => {
    const report = summarize(merge(files.map(rows => ({ version: 1, rows })), now), month);
    return [report.total, report.byModel, report.priced];
  };
  const plain = other(), named = other({ parts: [luna()] });
  const split = [1000, { 'gpt-6-luna': 700, other: 300 }, 700];
  assert.deepEqual(total([plain]), [1000, { other: 1000 }, 0]);
  assert.deepEqual(total([named]), split);
  // An older app's reading of the same session, before or after, or twice.
  for (const files of [[[named], [named]], [[plain], [named]], [[named], [plain]], [[plain, named, plain]]]) assert.deepEqual(total(...files), split);
  // Of two readings the larger counts, and keeps the name that either knows.
  const more = other({ total: 1500, cache: 900 });
  for (const files of [[[more], [named]], [[named], [more]]]) assert.deepEqual(total(...files), [1500, { 'gpt-6-luna': 700, other: 800 }, 700]);
  const grown = other({ total: 1500, cache: 900, parts: [luna({ total: 1100, cache: 800 })] });
  for (const files of [[[grown], [named]], [[named], [grown]]]) assert.deepEqual(total(...files), [1500, { 'gpt-6-luna': 1100, other: 400 }, 1100]);
  // A row that is all named leaves no empty rest.
  assert.deepEqual(total([other({ parts: [luna({ total: 1000, cache: 600, output: 100, write: 50 })] })]), [1000, { 'gpt-6-luna': 1000 }, 1000]);
  // Only 'other' has parts.
  assert.deepEqual(total([{ ...named, model: 'gpt-6.2-sol' }]), [1000, { 'gpt-6.2-sol': 1000 }, 1000]);
});

test('Parts that do not fit, or whose name is not public, leave the row as it is', () => {
  for (const parts of [[luna({ model: 'acme-gpt-6' }), luna({ model: 'gpt-6-luna-acme' })], null, 'gpt-6-luna', {}, [null], [7], [[luna()]], [luna({ total: 0 })], [luna({ total: -5 })], [luna({ total: 1.5 })],
    [luna({ total: 1001 })], [luna({ cache: 601, total: 800 })], [luna({ output: 101 })], [luna({ write: 51 })], [luna({ cache: null })],
    [luna({ total: 90 })], [luna({ write: 'x' })], [{ ...luna(), model: 'other' }], [{ ...luna(), model: undefined }]]) {
    const { rows } = merge([{ version: 1, rows: [other({ parts })] }], now);
    assert.deepEqual(rows, [other()], JSON.stringify(parts));
    assert.deepEqual(pieces(other({ parts })).map(({ model, total }) => [model, total]), [['other', 1000]], JSON.stringify(parts));
  }
  // Reasoning is a share of the output, and a part knows it only if its row does.
  const reasoned = reasoning => partsOf(other({ reasoning: 70 }), [luna({ reasoning })]);
  assert.deepEqual([60, 75, 81].map(count => reasoned(count).length), [1, 0, 0]);
  assert.deepEqual(partsOf(other(), [luna({ reasoning: 60 })]), [luna()]);
  // Each part fits alone, both together do not: the smaller stays in the rest.
  const terra = luna({ model: 'gpt-5.6-terra', total: 400, cache: 100, output: 20, write: 0 });
  assert.deepEqual(partsOf(other(), [luna(), terra]).map(part => part.model), ['gpt-6-luna']);
  // Of two readings of one name the larger counts, or the other one if only that fits.
  const small = luna({ total: 300, cache: 100 });
  for (const larger of [luna({ total: 900, cache: 800 }), luna({ cache: null, output: null })]) {
    assert.deepEqual(partsOf(other(), [larger], [small]), [small]);
    assert.deepEqual(pieces(other({ parts: [small, larger] })).map(({ total }) => total), [300, 700]);
  }
  assert.deepEqual(partsOf(other(), [small], [luna()]), [luna()]);
  // A row whose split is unknown can hold a part whose split is known.
  const unknown = other({ cache: null, output: null, write: 0, parts: [luna()] });
  assert.deepEqual(pieces(unknown).map(({ model, total, cache }) => [model, total, cache]), [['gpt-6-luna', 700, 500], ['other', 300, null]]);
});

test('The pieces of a row add up to the row, whatever its parts say', () => {
  // A fixed sequence, so that a failure can be repeated.
  let seed = 42;
  const random = below => (seed = (seed * 1103515245 + 12345) % 2147483648) % below;
  const names = [...laterNames, 'gpt-5.5', 'acme-private'];
  const counts = (limit) => {
    const total = 1 + random(limit), cache = random(total + 1), output = random(total - cache + 1), write = random(total - cache - output + 1);
    return { total, cache, output, write, ...(random(2) ? { reasoning: random(output + 1) } : {}) };
  };
  for (let i = 0; i < 3000; i++) {
    const row = other({ ...counts(1000), check: undefined });
    const parts = Array.from({ length: 1 + random(4) }, () => ({ model: names[random(names.length)], ...counts(600) }));
    const list = pieces({ ...row, parts });
    for (const field of ['total', 'cache', 'output', 'write', 'reasoning']) assert.equal(sum(list, field), row[field] ?? 0, JSON.stringify({ row, parts }));
    assert.ok(list.every(piece => piece.total > 0 && !('parts' in piece) && piece.model !== 'acme-private'));
    assert.equal(new Set(list.map(piece => piece.model)).size, list.length);
    assert.deepEqual(merge([{ version: 1, rows: [{ ...row, parts }] }], now).rows.flatMap(pieces), list.map(piece => {
      delete piece.check;
      return piece;
    }));
  }
});

test('The check of a Codex session stays whole when its row is shown in pieces', () => {
  const check = { base: 1000, turns: 990, compared: 3, missing: 0, different: 1, resets: 0 };
  const list = pieces(other({ check, parts: [luna()] }));
  assert.deepEqual(list.map(piece => piece.check), [check, undefined]);
});

test('Each later name in a Codex log reaches the report, the month and the payback with its value', async t => {
  const home = await folder(t);
  const made = ['acme-gpt-6-luna', 'gpt-6-luna-acme'];
  await codexLogs(home, [...laterNames, 'openai/gpt-6.3-astra', 'gpt-6-luna[1m]', ...made]);
  const env = { HOME: home };
  const report = await scan('codex', env, now, true);
  assert.doesNotMatch(JSON.stringify(report), /acme|secret-project|session-/);
  // For an app that does not know the names these are the rows it always had.
  assert.ok(report.rows.every(row => row.model === 'other'));
  const { byModel, total, priced, value } = summarize(merge([report], now), today.slice(0, 7));
  const expected = Object.fromEntries([...laterNames].map(name => [name, 1_100_000]));
  assert.deepEqual(byModel, { ...expected, 'gpt-6.3-astra': 1_100_000, 'gpt-6-luna': 2_200_000, other: 2_200_000 });
  assert.equal(total, (laterNames.size + 4) * 1_100_000);
  assert.equal(total - priced, 2_200_000, 'only the two made-up names have no price');
  const cost = [...laterNames, 'gpt-6.3-astra', 'gpt-6-luna'].reduce((usd, model) =>
    usd + priceRow({ model, total: 1_100_000, cache: 0, output: 100_000, write: 0 }).costUsd, 0);
  assert.ok(Math.abs(value - cost) < 0.01, `${value} ${cost}`);

  const month = await createMonthReader(scan)([{ id: 'codex' }], {}, env, now);
  assert.ok(Math.abs(month.rolling30dUsageByProviderUsd.codex - cost) < 0.01);
  assert.deepEqual(month.incompleteProviders, ['codex'], 'because of the made-up names');
  const { payload } = buildExportFromCollector({ now, historyPoints: month.historyPoints });
  assert.equal(payload.snapshot.month.perModel['gpt-5.6-terra']?.tokens, 1_100_000);
  assert.doesNotMatch(JSON.stringify(payload), /acme/);
});

test('A later name alone leaves no source incomplete', async t => {
  const home = await folder(t);
  await codexLogs(home, ['gpt-6-luna']);
  const month = await createMonthReader(scan)([{ id: 'codex' }], {}, { HOME: home }, now);
  assert.deepEqual(month.incompleteProviders, []);
  // 1M input at 0.10 and 0.1M output at 0.50 dollars.
  assert.ok(Math.abs(month.rolling30dUsageByProviderUsd.codex - 0.15) < 1e-9);
});

test('Saved history from an app without the names gets them, and no token a second time', async t => {
  const dir = await folder(t);
  const env = { HOME: 'home' };
  const save = rows => retainHistory('codex', env, { version: 1, rows }, now, true, dir);
  const shown = async rows => {
    const report = await save(rows);
    return [sum(report.rows), summarize(report, today.slice(0, 7)).byModel];
  };
  // As version 1.5.1 saved it: the counts alone, and a session whose log is gone.
  const gone = other({ key: '2'.repeat(32), total: 400, cache: 0 });
  await save([other(), gone]);
  const named = other({ parts: [luna()] });
  const expected = [1400, { 'gpt-6-luna': 700, other: 700 }];
  for (let i = 0; i < 2; i++) assert.deepEqual(await shown([named]), expected);
  // Without the log the name stays. After a while with the older app, which
  // saves the counts alone, a scan gives it back.
  assert.deepEqual(await shown([]), expected);
  const [file] = (await import('node:fs')).readdirSync(dir).filter(name => /^codex-[a-f0-9]+\.json$/.test(name));
  const saved = JSON.parse(await readFile(join(dir, file), 'utf8'));
  assert.deepEqual(saved.report.rows.map(row => row.model), ['other', 'other']);
  for (const row of saved.report.rows) delete row.parts;
  const body = JSON.stringify({ ...saved, checksum: createHash('sha256').update(JSON.stringify(saved.report)).digest('hex') });
  for (const name of [file, file + '.bak']) await writeFile(join(dir, name), body);
  assert.deepEqual(await shown([]), [1400, { other: 1400 }]);
  assert.deepEqual(await shown([named]), expected);
});

test('The report that is kept for the next start shows the names too', async t => {
  const dir = await folder(t);
  const scope = 'scope', sources = ['codex'];
  await recordPart({ dir, scope, sources }, 'batch', 'codex',
    { partial: false, retainedDates: [], rows: [other({ parts: [luna()] })] }, now);
  const report = await lastReport({ dir, scope, sources }, now);
  assert.deepEqual(report?.rows.map(row => [row.model, row.total]), [['gpt-6-luna', 700], ['other', 300]]);
});

test('A model that older counts had no name for is not called new', () => {
  const at = days => day(now + days * 86_400_000);
  const range = { start: at(-20), end: today };
  const rows = [];
  for (let i = -60; i <= 0; i++) {
    if (i === -40) continue;
    const row = (model, total) => ({ date: at(i), source: 'codex', model, total: total * 1e6, cache: 0, output: 0, write: 0 });
    rows.push(row('gpt-5.5', i < -10 ? 10 : 3), ...(i < -10 ? [] : [row('gpt-6-luna', 7)]));
  }
  const ids = list => titlesOf(list, range, today).map(({ id }) => id);
  assert.ok(ids(rows).includes('straight-to-prod'));
  const unnamed = { ...rows[0], date: at(-12), model: 'other', total: 1 };
  assert.ok(!ids([...rows, unnamed]).includes('straight-to-prod'));
});
