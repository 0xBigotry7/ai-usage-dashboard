import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { scan } from '../collector/league/route.mjs';

const reply = (sessionId, id, input, output) => JSON.stringify({
  type: 'assistant', sessionId, requestId: 'r' + id, timestamp: '2026-12-20T10:00:00.000Z',
  message: { id: 'm' + id, model: 'claude-opus-5-5', usage: { input_tokens: input, output_tokens: output } },
});

test('a session with only zero counters does not discard the Claude report', async () => {
  const home = await mkdtemp(join(tmpdir(), 'league-zero-'));
  try {
    const dir = join(home, '.claude', 'projects', 'p');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.jsonl'), reply('a', 1, 100, 20) + '\n');
    await writeFile(join(dir, 'b.jsonl'), reply('b', 2, 0, 0) + '\n');
    const report = await scan('claude', { HOME: home }, Date.parse('2026-12-21T00:00:00Z'), true);
    assert.deepEqual(report.rows.map(row => row.total), [120]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
