import test from "node:test";
import assert from "node:assert/strict";
import { accountCards, canPublish } from "../collector/account-cards.mjs";
import { orcaAntigravity } from "../collector/orca-antigravity.mjs";
import { normalizeAntigravityUsage } from "../collector/providers/antigravity.mjs";
import { withGauges } from "../collector/gauge.mjs";
import { widgetSnapshot } from "../collector/desktop-preferences.mjs";

const now = 1800000000000;
const point = [now / 1000 - 5000, 13, now / 1000 + 1000];
const data = { version: 1, series: {
  "local|antigravity|default|gemini-weekly": { windowMinutes: 10080, points: [point] },
  "local|antigravity|default|gemini-5h": { windowMinutes: 300, points: [[point[0], 18, now / 1000]] },
  "remote|antigravity|default|gemini-weekly": { windowMinutes: 10080, points: [[point[0], 67, point[2]]] },
} };

test("Orca uses only local Gemini changes, preserves age and drops reset windows", () => {
  const card = orcaAntigravity(data, now);
  assert.deepEqual(card.windows.map(w => w.usedPercent), [13]);
  assert.equal(Date.parse(card.updatedAt), point[0] * 1000);
  assert.equal(orcaAntigravity(data, point[2] * 1000), null);
  assert.equal(orcaAntigravity(data, point[0] * 1000 - 1), null);
});

test("an Orca reading and a command-line reading name the same limit the same way", () => {
  const future = { ...data.series["local|antigravity|default|gemini-weekly"], windowMinutes: 300,
    points: [[point[0], 18, now / 1000 + 600]] };
  const orca = orcaAntigravity({ version: 1, series: { ...data.series, "local|antigravity|default|gemini-5h": future } }, now);
  const cli = normalizeAntigravityUsage(
    "Gemini Models\tFive Hour Limit Remaining\t82%\t\nGemini Models\tWeekly Limit Remaining\t87%\t\n");
  // With Hybrid the two take turns on one card, as the file ages.
  const names = ({ id, label, durationSeconds, group, groupBrand, groupRank }) =>
    ({ id, label, durationSeconds, group, groupBrand, groupRank });
  assert.deepEqual(orca.windows.map(names), cli.windows.map(names));
});

test("split accounts keep independent stable IDs and do not sync either card", () => {
  for (const id of ["antigravity", "codex", "grok", "kimi"]) {
    const a = { ...orcaAntigravity(data, now), id };
    const b = { ...a, sourceKind: "remote_snapshot", updatedAt: new Date(now).toISOString() };
    const settings = { separateAccounts: true, localAlias: "Work", remoteAlias: "Home" };
    const desktop = { sources: { [id]: settings } };
    const cards = accountCards([a], [b], desktop);
    assert.deepEqual(cards.map(c => c.id), [id + "--local", id + "--remote"]);
    assert.equal(cards.filter(canPublish).length, 0);
    assert.equal(withGauges(cards).filter(c => c.gauge).length, 2);
    assert.deepEqual(widgetSnapshot({providers:cards}, true, now).pools.map(p => p.stale), [false,true]);
    settings.localAlias = "New";
    assert.equal(accountCards([a], [], desktop)[0].id, cards[0].id);
    assert.deepEqual(accountCards([a], [b], {sources:{}}), [a]);
    settings.mode = "off";
    assert.deepEqual(accountCards([a], [b], desktop), []);
  }
});

test("percentage-only windows cannot interrupt another account's history", async () => {
  const { HistoryStore } = await import("../collector/history.mjs");
  const history = new HistoryStore(":memory:");
  try {
    const card = { state:"ready", updatedAt:new Date().toISOString(), windows:[{id:"weekly", usedPercent:10}] };
    history.save(["grok", "antigravity--local", "antigravity--remote"].map(id => ({...card,id})));
    assert.equal(history.recent().length, 3);
  } finally {
    history.close();
  }
});

test("accountCards honors mode off for extra and follower accounts and canPublish blocks split/extra ids", () => {
  const grokExtra = { id: "grok--k3f9", name: "Grok Build · Work", sourceKind: "remote_snapshot" };
  const fable = { id: "claude-fable", name: "Claude Fable", sourceKind: "cli" };
  const fableExtra = { id: "claude-fable--c2", name: "Claude Fable · Work", sourceKind: "cli" };
  const desktop = { sources: { grok: { mode: "off" }, claude: { mode: "off" } } };
  assert.deepEqual(accountCards([fable, fableExtra, null], [grokExtra, null], desktop), []);
  assert.deepEqual(accountCards(null, null, null), []);
  assert.equal(canPublish(null), false);
  assert.equal(canPublish({ id: "codex--local", sourceKind: "cli" }), false);
  assert.equal(canPublish({ id: "grok--k3f9", sourceKind: "cli" }), false);
  assert.equal(canPublish({ id: "grok--k3f9", accountKey: "k3f9", accountPublish: true, sourceKind: "cli" }), true);
});

test("a fully expired hosted quota cannot replace an absent automatic source", () => {
  const expired = {
    id: "claude", state: "ready", sourceKind: "remote_snapshot",
    updatedAt: new Date(now - 35 * 86400000).toISOString(),
    windows: ["five_hour", "weekly"].map(id => ({ id, resetsAt: new Date(now - 30 * 86400000).toISOString() })),
    tokenUsage: { periodId: "today", totalTokens: 42 },
  };
  assert.deepEqual(accountCards([], [expired], {}, now), []);
  for (const config of [{ mode: "on" }, { alias: "Work" }]) {
    assert.deepEqual(accountCards([], [expired], { sources: { claude: config } }, now), [expired]);
  }
  for (const change of [{ balance: { value: 0 } }, { state: "error" }, { windows: [] },
    { updatedAt: new Date(now - 1000).toISOString() },
    { windows: [...expired.windows, { id: "other", resetsAt: new Date(now + 1000).toISOString() }] },
    { windows: [{ id: "unknown" }] }]) {
    const keep = { ...expired, ...change };
    assert.deepEqual(accountCards([], [keep], {}, now), [keep]);
  }
  const split = { sources: { codex: { separateAccounts: true } } };
  assert.equal(accountCards([], [{ ...expired, id: "codex" }], split, now)[0].id, "codex--remote");
});
