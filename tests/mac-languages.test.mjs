import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const source = new URL("../apps/macos-menu-bar/Sources/UsageMenuBar/", import.meta.url);
const swift = (file) => readFile(new URL(file, source), "utf8");

// Run the common literal checks on Linux too. LocalizationTests.swift covers
// computed keys, formatted collector messages and the runtime fallback behavior.
test("Mac translation tables cover literal tr calls and agree on their keys", async () => {
  const literals = new Set();
  for (const file of await readdir(source)) {
    if (!file.endsWith(".swift") || file === "Translations.swift") continue;
    for (const [, key] of (await swift(file)).matchAll(/\btr\("((?:[^"\\]|\\.)*)"/g)) {
      if (!key.includes("\\(")) literals.add(key);
    }
  }
  assert.ok(literals.size > 500);
  const tables = [...(await swift("Translations.swift")).matchAll(/^let (\w+)Words: \[String: String\] = \[([\s\S]*?)^\]/gm)];
  assert.equal(tables.length, 7);
  let reference;
  for (const [, language, body] of tables) {
    const keys = new Set();
    for (const [, key, value] of body.matchAll(/^\s*"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)"/gm)) {
      assert.ok(value.trim(), language + " is empty for " + key);
      assert.ok(!keys.has(key), language + " repeats " + key);
      keys.add(key);
    }
    assert.deepEqual([...literals].filter(key => !keys.has(key)), [], language);
    reference ??= keys;
    assert.deepEqual(keys, reference, language);
  }
});

// The mode's button under Sync & Privacy is short. The sentences beside it, such
// as "Signing in changes the network mode from ...", have its whole name.
test("the button of the starting mode is part of the mode's name in every language", async () => {
  const words = (table, key) => table.match(new RegExp(`^\\s*"${key.replace("+", "\\+")}": "(.*)",?$`, "m"))?.[1];
  const tables = [...(await swift("Translations.swift")).matchAll(/^let (\w+)Words: \[String: String\] = \[([\s\S]*?)^\]/gm)];
  assert.equal(tables.length, 7);
  for (const [, language, table] of tables) {
    const button = words(table, "Live Feeds");
    const name = words(table, "Local + Live Feeds");
    assert.ok(button && name?.endsWith(button), `${language}: the button says "${button}", the mode is called "${name}"`);
  }
  const chinese = await readFile(new URL("../README.zh-CN.md", import.meta.url), "utf8");
  assert.ok(chinese.includes(words(tables[0][2], "Local + Live Feeds")), "the Chinese README calls the mode something else");
});
