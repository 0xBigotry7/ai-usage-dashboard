import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { awaitingLocalReading, collectLocalProviders, isCollected, shownLocalProviders } from "../collector/providers/index.mjs";
import { describeSources } from "../collector/source-inventory.mjs";

const ids = ["claude", "opencode-local"];

async function fixture(t) {
  const HOME = await mkdtemp(join(tmpdir(), "burnrings-empty-local-"));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const project = join(HOME, ".claude", "projects", "synthetic");
  const openCode = join(HOME, ".local", "share", "opencode");
  await mkdir(project, { recursive: true });
  await mkdir(openCode, { recursive: true });
  const db = new DatabaseSync(join(openCode, "opencode.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)");
  // Forget the previous fixture's refresh clocks.
  await collectLocalProviders({ HOME }, { quiet: true, limitProviders: [] });
  const env = { HOME };
  const read = (options = {}) => collectLocalProviders(env, { quiet: true, limitProviders: ids, ...options });
  return { env, project, db, read };
}

test("empty Claude projects and OpenCode database stay discoverable without publishing setup cards", async t => {
  const { env, read, project, db } = await fixture(t);
  const frames = [];
  const initial = read({ onProgress: () => frames.push(shownLocalProviders()) });
  assert.ok(ids.every(awaitingLocalReading));
  assert.equal(awaitingLocalReading("antigravity"), false);
  assert.deepEqual(await initial, []);
  assert.ok(ids.every(id => !awaitingLocalReading(id)));
  assert.deepEqual(frames, [[], []]);
  const sources = await describeSources({}, env);
  for (const id of ids) {
    assert.equal(isCollected(id, {}, env), true);
    assert.equal(sources.find(source => source.id === id).mode, "auto");
  }

  const created = Date.now() - 1000;
  await writeFile(join(project, "session.jsonl"), JSON.stringify({
    type: "assistant", uuid: "reply", requestId: "req", timestamp: new Date(created).toISOString(),
    message: { role: "assistant", model: "claude-test", usage: { input_tokens: 17, output_tokens: 3 } },
  }) + "\n");
  db.prepare("INSERT INTO session_message VALUES ('reply', 'session', 'assistant', ?)").run(JSON.stringify({
    model: { id: "test", providerID: "local" }, time: { created },
    tokens: { input: 21, output: 2, cache: { read: 0, write: 0 } },
  }));
  const visible = await read({ force: true });
  assert.deepEqual(visible.map(card => [card.id, card.tokenUsage?.totalTokens]), [
    ["claude", 20], ["opencode-local", 23],
  ]);
  assert.deepEqual(shownLocalProviders(), visible);
});

test("explicit source selections still explain missing readings and a real zero remains visible", async t => {
  const { env, read } = await fixture(t);
  const desktop = { sources: Object.fromEntries(ids.map(id => [id, { mode: "on" }])) };
  const states = cards => cards.map(card => [card.id, card.state]);
  const expected = ids.map(id => [id, "needs_configuration"]);
  assert.deepEqual(states(await read({ desktop })), expected);
  const custom = { sources: { claude: { method: "passive" }, "opencode-local": { alias: "Work" } } };
  assert.deepEqual(states(await read({ desktop: custom })), expected);
  env.USAGE_HUB_PROVIDERS = ids.join(",");
  assert.deepEqual(states(await read()), expected);
  delete env.USAGE_HUB_PROVIDERS;
  assert.deepEqual(await read(), []);

  env.USAGE_HUB_CLAUDE_QUOTA_FILE = join(env.HOME, "quota.json");
  assert.deepEqual(states(await read()), [["claude", "needs_configuration"]]);
  const now = Date.now();
  await writeFile(env.USAGE_HUB_CLAUDE_QUOTA_FILE, JSON.stringify({
    capturedAt: new Date(now - 1000).toISOString(),
    rateLimits: { seven_day: { used_percentage: 0, resets_at: Math.floor(now / 1000) + 3600 } },
  }));
  const [zero] = await read();
  assert.equal(zero.windows[0].usedPercent, 0);
});

test("a malformed OpenCode record still surfaces a diagnostic", async t => {
  const { db, read } = await fixture(t);
  db.exec("INSERT INTO session_message VALUES ('reply', 'session', 'assistant', '{')");
  const [failed] = await read();
  assert.equal(failed.id, "opencode-local");
  assert.match(failed.message, /could not read/i);
});
