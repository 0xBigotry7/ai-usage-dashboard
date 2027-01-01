import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// What a person is told at the first start, as it went on a new Mac.
const read = (name) => readFile(new URL(`../${name}`, import.meta.url), "utf8");

// macOS 15 asks twice and wants the password. The blue button in both questions
// throws the app away. Every later copy from a browser is refused again.
test("the app's guides name every button of the first start, in order", async () => {
  for (const [guide, buttons, updates] of [
    ["README.md", ["Done", "Move to Trash", "Security", "Open Anyway", "Open Anyway", "password"], "(#updates)"],
    ["README.zh-CN.md", ["完成", "移到废纸篓", "安全性", "仍要打开", "仍要打开", "密码"], "(#更新)"],
  ]) {
    const text = await read(`apps/macos-menu-bar/${guide}`);
    const start = text.indexOf("\n1. ");
    const [list, next] = text.slice(start).split("\n\n");
    assert.ok(next.includes(updates), `${guide} doesn't say how to get later versions`);
    const steps = list.replace(/\s+/g, " ");
    let from = 0;
    for (const button of buttons) {
      from = steps.indexOf(button, from) + button.length;
      assert.ok(from >= button.length, `${guide}: "${button}" is missing, or comes too early`);
    }
  }
});

// The app asks the vendors from the first start on.
test("`burnrings menubar` ends without asking for a setting that is on", async () => {
  assert.doesNotMatch(await read("bin/cli.mjs"), /To allow provider queries/);
});
