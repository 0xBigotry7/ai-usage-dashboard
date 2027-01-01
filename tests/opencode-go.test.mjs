import assert from "node:assert/strict";
import test from "node:test";
import {
  collectOpenCodeGoUsage,
  normalizeOpenCodeGoUsage,
} from "../collector/providers/opencode-go.mjs";

test("normalizes the three shared OpenCode Go meters", () => {
  const result = normalizeOpenCodeGoUsage({
    usage: {
      rolling: { status: "ok", percent: 20, resetsAt: "2030-02-03T12:00:00.000Z" },
      weekly: { status: "ok", percent: 35, resetsAt: "2030-02-04T00:00:00.000Z" },
      monthly: { status: "ok", percent: 60, resetsAt: "2030-03-01T00:00:00.000Z" },
    },
  });

  assert.equal(result.state, "ready");
  assert.deepEqual(result.windows.map((w) => w.id), ["five_hour", "weekly", "monthly"]);
  assert.deepEqual(result.windows.map((w) => w.usedPercent), [20, 35, 60]);
  assert.equal(result.windows[1].resetsAt, "2030-02-04T00:00:00.000Z");
  assert.equal(result.balance, null);
});

test("accepts an unwrapped payload and flags a reached limit", () => {
  const result = normalizeOpenCodeGoUsage({
    rolling: { status: "limited", percent: 100, resetsAt: "2030-02-03T12:00:00.000Z" },
  });
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].usedPercent, 100);
  assert.match(result.message, /Limit reached: 5-hour/);
});

test("does not invent meters from a payload without figures", () => {
  const result = normalizeOpenCodeGoUsage({ usage: { weekly: {} } });
  assert.equal(result.windows.length, 0);
  assert.match(result.message, /no usage meters/);
  // Without a single meter it is not the usage document at all.
  assert.throws(() => normalizeOpenCodeGoUsage({ usage: {} }));
});

test("asks for configuration without a key or an OpenCode program", async () => {
  const result = await collectOpenCodeGoUsage({ HOME: "/nonexistent", PATH: "/nonexistent" });
  assert.equal(result.state, "needs_configuration");
  assert.deepEqual(result.windows, []);
});

test("rejects array meters, invalid keys, and HTTP redirects without fallback", async (t) => {
  assert.throws(() => normalizeOpenCodeGoUsage({ usage: { weekly: [] } }));

  const invalid = await collectOpenCodeGoUsage({ OPENCODE_GO_API_KEY: "bad\nkey" });
  assert.equal(invalid.state, "needs_configuration");
  assert.equal(invalid.retryable, false);

  const calls = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
  };
  const redirected = await collectOpenCodeGoUsage({ OPENCODE_GO_API_KEY: "synthetic-key" });
  assert.equal(redirected.state, "error");
  assert.equal(redirected.retryable, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, "manual");
  assert.doesNotMatch(redirected.message, /evil\.example/);
});
