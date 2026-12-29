import assert from 'node:assert/strict';
import test from 'node:test';
import { sourcePicker } from '../collector/league/source-picker.mjs';
import { boardSources } from '../collector/league/stats.mjs';

const legacy = ['codex', 'claude', 'kimi', 'antigravity', 'opencode', 'gemini-cli', 'qwen-code', 'command-code'];
const ids = Object.keys(boardSources);
function preferences(initial) {
  const settings = new Map();
  if (initial) settings.set('league-sources', JSON.stringify(initial));
  return {
    getItem(key) { return settings.get(key) ?? null; },
    setItem(key, value) { settings.set(key, value); },
  };
}
const reply = (...sources) => async () => Response.json({ sources });
const visible = picker => picker.choices().filter(choice => choice.visible).map(choice => choice.id);
const checked = picker => picker.choices().filter(choice => choice.checked).map(choice => choice.id);

test('first use and legacy all-tools defaults follow only evidence returned by the local collector', async () => {
  for (const saved of [undefined, [...legacy].reverse()]) {
    const storage = preferences(saved);
    const picker = sourcePicker(ids, storage);
    assert.equal(picker.wantsScan, true);
    assert.deepEqual(visible(picker), []);
    assert.equal(await picker.discover(async (path, options) => {
      assert.equal(path, './discover');
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(options.headers, { 'X-League-Local': 'scan' });
      return Response.json({ sources: ['codex', 'unknown', 'codex', 'zcode'] });
    }), 'ready');
    assert.deepEqual(visible(picker), ['codex', 'zcode']);
    assert.deepEqual(checked(picker), ['codex', 'zcode']);
    await picker.discover(reply('kimi'));
    assert.deepEqual(checked(picker), ['kimi']);
    assert.equal(sourcePicker(ids, storage).wantsScan, true);
  }
});

test('a partial legacy selection preserves exclusions and only shows tools with evidence', async () => {
  const storage = preferences(legacy.filter(id => id !== 'claude'));
  const picker = sourcePicker(ids, storage);
  await picker.discover(reply('codex', 'kimi', 'antigravity', 'claude', 'zcode'));
  assert.deepEqual(visible(picker), ['codex', 'claude', 'kimi', 'antigravity', 'zcode']);
  assert.deepEqual(checked(picker), ['codex', 'kimi', 'antigravity']);
  picker.select('kimi', false);
  const reopened = sourcePicker(ids, storage);
  await reopened.discover(reply('codex', 'kimi', 'opencode'));
  assert.deepEqual(checked(reopened), ['codex', 'opencode']);
  assert.deepEqual(visible(reopened), ['codex', 'kimi', 'opencode']);
});

test('explicit choices, including no tools, survive discovery, manual additions and reopening', async () => {
  const storage = preferences([]);
  const picker = sourcePicker(ids, storage);
  await picker.discover(reply('codex'));
  assert.deepEqual(visible(picker), ['codex']);
  assert.deepEqual(checked(picker), []);
  picker.select('zcode', true);
  picker.select('unknown', true);
  const reopened = sourcePicker(ids, storage);
  await reopened.discover(reply('codex', 'kimi'));
  assert.deepEqual(visible(reopened), ['codex', 'kimi', 'zcode']);
  assert.deepEqual(checked(reopened), ['zcode']);
  reopened.select('zcode', false);
  assert.deepEqual(visible(reopened), ['codex', 'kimi']);
  reopened.clear();
  assert.equal(sourcePicker(ids, storage).wantsScan, false);
});

test('a delayed response cannot undo a change made in the picker', async () => {
  const picker = sourcePicker(ids, preferences([]));
  const pending = Promise.withResolvers();
  const result = picker.discover(() => pending.promise);
  picker.select('kimi', true);
  pending.resolve(Response.json({ sources: ['codex'] }));
  await result;
  assert.deepEqual(checked(picker), ['kimi']);
  assert.deepEqual(visible(picker), ['codex', 'kimi']);
});

test('empty, failed or invalid discovery never checks all tools and still permits manual choices', async () => {
  for (const request of [reply(), () => Response.error(), () => Response.json({ sources: 'codex' }), () => { throw Error(); }]) {
    const picker = sourcePicker(ids, preferences());
    assert.notEqual(await picker.discover(request), 'ready');
    assert.deepEqual(visible(picker), []);
    assert.deepEqual(checked(picker), []);
    picker.select('kimi', true);
    assert.deepEqual(checked(picker), ['kimi']);
  }
  for (const storage of [undefined, { getItem: () => '{' }]) {
    const picker = sourcePicker(ids, storage);
    await picker.discover(reply('codex'));
    assert.deepEqual(checked(picker), []);
    picker.select('codex', true);
    assert.deepEqual(checked(picker), ['codex']);
  }
});

test('unchecking the last visible tool opts out of future automatic scans', async () => {
  const storage = preferences(legacy);
  const picker = sourcePicker(ids, storage);
  await picker.discover(reply('codex'));
  picker.select('codex', false);
  const reopened = sourcePicker(ids, storage);
  assert.equal(reopened.wantsScan, false);
  await reopened.discover(reply('kimi'));
  assert.deepEqual(checked(reopened), []);
  assert.deepEqual(visible(reopened), ['kimi']);
});
