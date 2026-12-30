import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sanitizeErrorText } from "../collector/provider-refresh.mjs";
import { collectAntigravityUsage } from "../collector/providers/antigravity.mjs";

const refreshModule = fileURLToPath(new URL("../collector/provider-refresh.mjs", import.meta.url));

// Redaction once took time that grew with the square of the line: 4 s for
// 64 KB, hours for this. It runs on the collector's only thread, so the
// collector answered nobody meanwhile. A process of its own, because a stuck
// pattern cannot be stopped from inside.
test("a line of several megabytes is redacted at once", () => {
  const script = `
    import { sanitizeErrorText } from ${JSON.stringify(refreshModule)};
    for (const piece of ["x", "user@", "a.b@c.", "eyJ", "/Users/a/", "sk-"]) {
      const said = sanitizeErrorText(piece.repeat(Math.ceil(4_000_000 / piece.length)), 160);
      if (said.length > 160) throw new Error("longer than asked for");
    }
  `;
  const started = performance.now();
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const took = Math.round(performance.now() - started);
  assert.equal(run.signal, null, `still redacting after ${took} ms`);
  assert.equal(run.status, 0, run.stderr);
});

test("a tool that prints megabytes without a line break gets its error card at once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-long-line-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agyBin = join(dir, "agy");
  await writeFile(agyBin, "#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\0' x\nexit 1\n");
  await chmod(agyBin, 0o755);

  // Processor time of this thread and not the clock: starting the tool can
  // take seconds on a busy machine, and that is no work of the collector's.
  const before = process.cpuUsage();
  const card = await collectAntigravityUsage({ USAGE_HUB_AGY_BIN: agyBin, PATH: process.env.PATH, HOME: dir });
  // The card comes when the tool is stopped; what it had printed was redacted
  // after that, when it was seen to end. Wait for that to be over.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const busyMs = Math.round(process.cpuUsage(before).user / 1_000);

  assert.equal(card.state, "error");
  assert.match(card.message, /more output than a list of limits/);
  // The old code held the thread for 4 s and more on the first 64 KB alone.
  assert.ok(busyMs < 1_500, `the collector's thread was busy for ${busyMs} ms`);
});

test("redaction still covers what it reads of a long line", () => {
  const long = `failed for a.user@example.com with sk-abcdefgh12345678 ${"x".repeat(100_000)}`;
  assert.equal(sanitizeErrorText(long, 60), "failed for [account] with [credential] xxxxxxxxxxxxxxxxxxxxx");
  assert.equal(sanitizeErrorText(`\n  short one  \n${"y".repeat(100_000)}`), "short one");
});

test("an address or a key cut in two where the reading stops is not shown", () => {
  const paths = `${`/Users/someone/${"b".repeat(80)} `.repeat(4)}then `;
  for (const secret of ["a.person@example.com", "sk-abcdefgh12345678", "Bearer abcdefgh12345678"]) {
    // Wherever the reading stops, in the secret, before it or after it.
    for (let padding = 0; padding < 400; padding += 1) {
      const said = sanitizeErrorText(`${paths}${"z ".repeat(padding)}${secret} and more ${"x".repeat(1_000)}`);
      assert.doesNotMatch(said, /a\.per|sk-|Bearer \w/, `padding ${padding}: ${said}`);
      assert.ok(said.startsWith("[path] [path] [path] [path] then"), said);
    }
  }
});
