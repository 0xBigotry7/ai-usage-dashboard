import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectByMethod } from "../collector/collection-method.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";
import { cardFromSnapshot, snapshotFromStatus } from "../collector/agy-statusline.mjs";

const hour = 3_600_000;
const now = Date.parse("2030-01-01T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const limit = (fraction, end) => ({ remaining_fraction: fraction, reset_time: iso(end) });
const input = (at = now) => ({
  product: "antigravity", session_id: "private-fixture",
  quota: {
    "gemini-weekly": { ...limit(0.8234, at + 72 * hour), extra: "private-fixture" },
    "gemini-5h": limit(1, at + 5 * hour),
    "3p-weekly": limit(0.2, at + 48 * hour),
  },
});

test("Gemini quotas retain capture time and expire independently without a moving reset", () => {
  const snapshot = snapshotFromStatus(input(), now);
  const read = offset => cardFromSnapshot(snapshot, now + offset);
  const card = read(hour);
  assert.equal(card.updatedAt, iso(now));
  assert.deepEqual(card.windows.map(w => [w.id, w.usedPercent, w.resetsAt]), [
    ["gemini_5h", 0, null], ["gemini_weekly", 17.66, iso(now + 72 * hour)],
  ]);
  assert.deepEqual(read(5 * hour).windows.map(w => w.id), ["gemini_weekly"]);
  assert.equal(read(72 * hour), null);
  assert.doesNotMatch(JSON.stringify([snapshot, card]), /private-fixture|3p-weekly/);
});

test("a used five-hour allowance has its own actual deadline", () => {
  const source = input();
  source.quota["gemini-5h"] = limit(0.625, now + hour);
  const snapshot = snapshotFromStatus(source, now);
  const short = cardFromSnapshot(snapshot, now).windows.find(w => w.id === "gemini_5h");
  assert.equal(short.usedPercent, 37.5);
  assert.equal(short.resetsAt, iso(now + hour));
  assert.deepEqual(cardFromSnapshot(snapshot, now + hour).windows.map(w => w.id), ["gemini_weekly"]);
});

test("relative reset times are anchored at capture and never advance on read", () => {
  const source = input();
  source.quota["gemini-5h"] = { remaining_fraction: 0, reset_in_seconds: 3600 };
  const snapshot = snapshotFromStatus(source, now);
  assert.equal(cardFromSnapshot(snapshot, now - 1), null);
  const [window] = cardFromSnapshot(snapshot, now + hour / 2).windows;
  assert.equal(window.usedPercent, 100);
  assert.equal(window.resetsAt, iso(now + hour));
});

test("ignore other products, disabled quotas, expired readings and malformed values", () => {
  assert.equal(snapshotFromStatus({ ...input(), product: "other" }, now), null);
  const valid = limit(0.5, now + hour);
  for (const weekly of [undefined, { ...valid, disabled: true }, limit(0.1, now),
    limit(-1, now + hour), limit(1.1, now + hour), limit("0.5", now + hour),
    { ...valid, reset_time: "invalid" }]) {
    const quota = { "3p-weekly": valid, "gemini-weekly": weekly };
    assert.equal(snapshotFromStatus({ product: "antigravity", quota }, now), null);
  }
  assert.equal(cardFromSnapshot({}, now), null);
});

test("the stdin hook writes only a private quota snapshot and stays silent", async t => {
  const home = await mkdtemp(join(tmpdir(), "agy-statusline-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../collector/agy-statusline.mjs", import.meta.url));
  const run = (data, path) => {
    const child = spawnSync(process.execPath, path ? [script, path] : [script], {
      input: data, encoding: "utf8", cwd: home, env: { HOME: home }, timeout: 5000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "");
    assert.equal(child.stderr, "");
  };
  run(JSON.stringify(input(Date.now())));
  const path = join(home, ".usage-hub", "antigravity-quota.json");
  const raw = await readFile(path, "utf8");
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.doesNotMatch(raw, /private-fixture|3p-weekly/);
  assert.equal(cardFromSnapshot(JSON.parse(raw), Date.now()).windows.length, 2);
  run("{");
  run(" ".repeat(300_000));
  run(JSON.stringify({ product: "antigravity", quota: {} }));
  assert.equal(await readFile(path, "utf8"), raw);
  const other = join(home, "other", "quota.json");
  run(JSON.stringify(input(Date.now())), other);
  const [extra] = await collectByMethod({ id: "antigravity" }, "passive",
    { HOME: home, USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: other }, () => assert.fail(), Date.now(), true);
  assert.equal(extra.state, "ready");
});

test("the installed command feeds Passive and Hybrid without a vendor executable", async t => {
  const home = await mkdtemp(join(tmpdir(), "burnrings-quota-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
  const env = { HOME: home };
  const child = spawnSync(process.execPath, [cli, "agy-statusline"], {
    env, cwd: home, input: JSON.stringify(input(Date.now())), encoding: "utf8", timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout + child.stderr, "");
  const [card] = await collectLocalProviders({ ...env, USAGE_HUB_PROVIDERS: "antigravity" }, {
    desktop: { sources: { antigravity: { mode: "on", method: "passive" } } }, force: true, quiet: true,
  });
  assert.equal(card.sourceKind, "local_cache");
  assert.deepEqual(card.windows.map(w => w.id), ["gemini_5h", "gemini_weekly"]);
  const never = () => assert.fail("unexpected account query");
  const adapter = { id: "antigravity" };
  const fresh = Date.parse(card.updatedAt) + 1000;
  // The same card, but for the mark that only Passive has: nobody asks here.
  const [hybrid] = await collectByMethod(adapter, "hybrid", env, never, fresh);
  assert.deepEqual({ ...hybrid, passive: true }, card);
  const [extra] = await collectByMethod(adapter, "passive", env, never, fresh, true);
  assert.equal(extra.state, "needs_configuration");
  const [missing] = await collectByMethod(adapter, "passive",
    { ...env, USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: join(home, "missing") }, never, fresh);
  assert.equal(missing.state, "needs_configuration");
  const [old] = await collectByMethod(adapter, "passive", env, never, fresh + 6 * hour);
  assert.equal(old.updatedAt, card.updatedAt);
  assert.deepEqual(old.windows.map(w => w.id), ["gemini_weekly"]);
});
