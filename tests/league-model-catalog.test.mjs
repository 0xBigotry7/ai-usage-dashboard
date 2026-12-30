import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogModel, catalogReader } from '../collector/league/atlas/atlas.mjs';

test('The optional catalog loads on demand and shares a single request across the frame', async () => {
  const request = Promise.withResolvers();
  let reads = 0;
  const read = catalogReader(() => { reads++; return request.promise; });
  await Promise.resolve();
  assert.equal(reads, 0);
  const models = read();
  const credits = read();
  await Promise.resolve();
  assert.equal(reads, 1);
  request.resolve({ models: [], credits: 'Sample' });
  assert.equal((await models).models.length, 0);
  assert.equal((await credits).credits, 'Sample');
  assert.equal(await read(), await models);
  assert.equal(reads, 1);
});

test('A failed read does not poison later catalog opens', async () => {
  let attempts = 0;
  const snapshot = { models: [] };
  const read = catalogReader(() => {
    if (!attempts++) throw Error('offline');
    return snapshot;
  });
  await assert.rejects(read(), /offline/);
  assert.equal(await read(), snapshot);
  assert.equal(attempts, 2);
});

test('Model details accept only exact keys, display names or declared aliases', () => {
  const model = { modelKey: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' };
  const snapshot = { models: [model] };
  for (const key of ['kimi-k3.1-pro', 'Kimi k3.1 Pro', '  kimi-code/k3.1-pro  ']) {
    assert.equal(catalogModel(snapshot, key), model);
  }
  for (const key of ['kimi-k3', 'kimi-k3.1-pro-2', 'local/kimi-k3.1-pro', 'constructor', 'other']) {
    assert.equal(catalogModel(snapshot, key), undefined);
  }
});
