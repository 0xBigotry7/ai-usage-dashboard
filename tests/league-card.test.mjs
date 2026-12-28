import assert from 'node:assert/strict';
import test from 'node:test';
import { amountOf, modelName, rhythm, strengthOf, tierOf } from '../collector/league/card.mjs';

test('a card never rounds a total up to the next level', () => {
  assert.deepEqual(amountOf(99_999_999), ['99.9', 'M']);
  assert.deepEqual(amountOf(99_999_999, 'zh-Hans'), ['9,999', '万']);
  assert.deepEqual(amountOf(100_000_000, 'zh-Hans'), ['1', '亿']);
  assert.deepEqual(amountOf(435_000_000, 'ko'), ['4.35', '억']);
  assert.deepEqual(amountOf(1_240_000_000_000, 'ja'), ['1.24', '兆']);
  assert.deepEqual(amountOf(999), ['999', '']);
  assert.deepEqual(amountOf(0), ['0', '']);
});

test('the sky changes at the level and grows inside it', () => {
  assert.deepEqual([0, 1, 1e8 - 1, 1e8, 1e9, 1e10, 5e10, 1e11, 5e11, 1e12, 1e13].map((n) => tierOf(n).name),
    ['Ice', 'Ice', 'Ice', 'Aurora', 'Solar', 'Titan', 'Pulsar', 'Supernova', 'Quasar', 'Singularity', 'Singularity']);
  for (const [low, high] of [[1e6, 9e7], [1e8, 9e8], [1e9, 9e9], [1e10, 4e10], [5e10, 9e10], [1e11, 4e11], [5e11, 9e11], [1e12, 1e13]]) {
    assert.ok(strengthOf(low) < strengthOf(high), `${low} is weaker than ${high}`);
  }
  for (const n of [0, 1, 1e5, 1e8, 1e12, 1e15]) assert.ok(strengthOf(n) >= 0 && strengthOf(n) <= 1);
});

test('the days shape the light, however long the period is', () => {
  const busy = rhythm([['2026-11-01', 1], ['2026-11-20', 900]], '2026-11-01', 30);
  assert.ok(busy(19.5 / 30) > busy(9.5 / 30));
  for (const span of [1, 7, 30, 400]) {
    const beat = rhythm([['2026-11-01', 5]], '2026-11-01', span);
    for (const s of [0, 0.5, 1]) assert.ok(beat(s) >= 0 && beat(s) <= 1, `${span} days`);
  }
});

test('models are written the way their makers write them', () => {
  for (const [id, name] of [['claude-opus-4-6', 'Claude Opus 4.6'], ['claude-sonnet-5', 'Claude Sonnet 5'],
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'], ['gpt-6.2-sol', 'GPT-6.2 Sol'], ['kimi-k3', 'Kimi K3'],
    ['gemini-3.1-pro', 'Gemini 3.1 Pro'], ['some-local-model', 'some-local-model']]) assert.equal(modelName(id), name);
});
