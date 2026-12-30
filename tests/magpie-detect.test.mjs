import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { detectMagpie, formatDoctorReport, runDoctor } from "../bin/doctor.mjs";

// Every line below is invented for this test. None comes from a real log.
const SYNTHETIC_ACCOUNT = "synthetic-person@example.invalid";
const SYNTHETIC_LINES = [
  `{"t":"2026-01-02T03:04:05Z","agent":"fixture-tool","provider":"fixture-plan","providerAccount":"${SYNTHETIC_ACCOUNT}","in":11,"out":7}`,
  `{"t":"2026-01-02T03:05:06Z","agent":"fixture-tool","provider":"fixture-plan","providerAccount":"${SYNTHETIC_ACCOUNT}","in":3,"out":2}`,
  `{"t":"2026-01-02T03:06:07Z","agent":"other-fixture","provider":"fixture-plan","in":5,"out":1}`,
];
const SYNTHETIC_KEY = "sk-synthetic-magpie-fixture-must-never-be-read-424242";
// Files Magpie keeps beside its log that hold keys, sign-ins or settings.
const KEY_FILES = [
  "providers.json",
  "logins.json",
  "local-key",
  "caller-keys.json",
  "plugin-auth.json",
  "settings.json",
  "quotas.json",
];

async function makeHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), "usage-magpie-home-"));
  t.after(async () => {
    // Restore access first, so an unreadable fixture can be removed.
    const dir = path.join(home, ".config", "magpie");
    for (const name of ["usage.jsonl", ...KEY_FILES]) {
      await chmod(path.join(dir, name), 0o600).catch(() => {});
    }
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

async function makeMagpieDir(home, { keyFiles = true } = {}) {
  const dir = path.join(home, ".config", "magpie");
  await mkdir(dir, { recursive: true });
  if (keyFiles) {
    for (const name of KEY_FILES) {
      const file = path.join(dir, name);
      await writeFile(file, `{"key":"${SYNTHETIC_KEY}"}\n`);
      await chmod(file, 0o000);
    }
  }
  return dir;
}

// Records every path handed to the file system by the probe.
function spyFs() {
  const calls = [];
  const wrap = (name, fn) => (target, ...rest) => {
    calls.push({ name, target: String(target) });
    return fn(target, ...rest);
  };
  return {
    calls,
    fsImpl: {
      lstat: wrap("lstat", lstat),
      open: wrap("open", open),
      readdir: wrap("readdir", readdir),
      stat: wrap("stat", stat),
    },
  };
}

function doctorOptions(home, env = {}) {
  return {
    env: { PATH: "", ...env },
    homeDir: home,
    packageVersion: "0.0.0-test",
    platform: "linux",
    arch: "x64",
    fetchImpl: async () => { throw new Error("offline"); },
    probePortImpl: async () => false,
  };
}

test("Magpie absent: the probe returns null and doctor prints nothing about it", async (t) => {
  const home = await makeHome(t);
  assert.equal(await detectMagpie({ env: {}, homeDir: home }), null);

  // A file where the folder would be is not a Magpie folder.
  await mkdir(path.join(home, ".config"), { recursive: true });
  await writeFile(path.join(home, ".config", "magpie"), "not a folder\n");
  assert.equal(await detectMagpie({ env: {}, homeDir: home }), null);

  const report = await runDoctor(doctorOptions(home));
  assert.equal(report.checks.some((check) => check.id === "magpie"), false);
  assert.equal(/magpie/i.test(formatDoctorReport(report)), false);
});

test("Magpie folder without a log, and with an empty log", async (t) => {
  const home = await makeHome(t);
  const dir = await makeMagpieDir(home);

  const noLog = await detectMagpie({ env: {}, homeDir: home });
  assert.equal(noLog.log, "missing");
  assert.equal(noLog.lines, null);
  const noLogReport = await runDoctor(doctorOptions(home));
  assert.equal(
    noLogReport.checks.find((check) => check.id === "magpie").summary,
    "detected at ~/.config/magpie: no usage log yet (support planned)",
  );

  await writeFile(path.join(dir, "usage.jsonl"), "");
  const empty = await detectMagpie({ env: {}, homeDir: home });
  assert.equal(empty.log, "counted");
  assert.equal(empty.lines, 0);
  assert.equal(empty.bytes, 0);
  const emptyReport = await runDoctor(doctorOptions(home));
  const check = emptyReport.checks.find((item) => item.id === "magpie");
  assert.equal(check.status, "info");
  assert.equal(check.fix, null);
  assert.equal(
    check.summary,
    "detected at ~/.config/magpie: 0 usage log lines (0 B; counted only, not read yet; support planned)",
  );
});

test("Magpie log with lines: counts only, and no line content reaches the report", async (t) => {
  const home = await makeHome(t);
  const dir = await makeMagpieDir(home);
  // The last line has no ending: Magpie may still be writing it, so it is not counted.
  const text = `${SYNTHETIC_LINES.join("\n")}\n{"t":"2026-01-02T03:07`;
  await writeFile(path.join(dir, "usage.jsonl"), text);
  await mkdir(path.join(dir, "usage-archive"));
  // One rotated part can exist as plain text and gzip at once: still one part.
  await writeFile(path.join(dir, "usage-archive", "usage-000001.jsonl"), "x\n");
  await writeFile(path.join(dir, "usage-archive", "usage-000001.jsonl.gz"), "x");
  await writeFile(path.join(dir, "usage-archive", "usage-000002.jsonl.gz"), "x");
  await writeFile(path.join(dir, "usage-archive", "notes.txt"), "x");

  const found = await detectMagpie({ env: {}, homeDir: home });
  assert.deepEqual(found, {
    dir,
    log: "counted",
    lines: 3,
    bytes: Buffer.byteLength(text),
    archivedParts: 2,
    error: null,
  });

  const before = await stat(home);
  const report = await runDoctor(doctorOptions(home));
  const check = report.checks.find((item) => item.id === "magpie");
  assert.equal(
    check.summary,
    `detected at ~/.config/magpie: 3 usage log lines (${Buffer.byteLength(text)} B, 2 archived parts; counted only, not read yet; support planned)`,
  );
  const rendered = formatDoctorReport(report);
  assert.match(rendered, /\[INFO\] Magpie: detected at ~\/\.config\/magpie: 3 usage log lines/);
  for (const output of [rendered, JSON.stringify(report), JSON.stringify(found)]) {
    assert.equal(output.includes(SYNTHETIC_ACCOUNT), false, "account must not be reported");
    assert.equal(output.includes("fixture-tool"), false, "line content must not be reported");
    assert.equal(output.includes(SYNTHETIC_KEY), false, "key must not be reported");
  }
  // Magpie alone never turns a passing doctor run into a failing one.
  assert.equal(check.status, "info");
  // Read-only: nothing was created or changed in the home or the Magpie folder.
  assert.equal((await stat(home)).mtimeMs, before.mtimeMs);
  assert.deepEqual((await readdir(dir)).sort(), [...KEY_FILES, "usage-archive", "usage.jsonl"].sort());
  assert.equal((await stat(path.join(dir, "usage.jsonl"))).size, Buffer.byteLength(text));
});

test("Magpie folder follows USAGE_HUB_MAGPIE_DIR, then XDG_CONFIG_HOME", async (t) => {
  const home = await makeHome(t);
  const xdg = path.join(home, "xdg");
  const portable = path.join(home, "portable", "data");
  await mkdir(path.join(xdg, "magpie"), { recursive: true });
  await mkdir(portable, { recursive: true });
  await writeFile(path.join(xdg, "magpie", "usage.jsonl"), "{}\n");
  await writeFile(path.join(portable, "usage.jsonl"), "{}\n{}\n");

  assert.equal((await detectMagpie({ env: { XDG_CONFIG_HOME: xdg }, homeDir: home })).lines, 1);
  // Magpie ignores a relative XDG_CONFIG_HOME, and so does the probe.
  assert.equal(await detectMagpie({ env: { XDG_CONFIG_HOME: "xdg" }, homeDir: home }), null);
  const chosen = await detectMagpie({
    env: { XDG_CONFIG_HOME: xdg, USAGE_HUB_MAGPIE_DIR: portable },
    homeDir: home,
  });
  assert.equal(chosen.dir, portable);
  assert.equal(chosen.lines, 2);
});

test("Magpie log that cannot be read, or is a link, is reported without being opened", async (t) => {
  const home = await makeHome(t);
  const dir = await makeMagpieDir(home);
  const logPath = path.join(dir, "usage.jsonl");

  // A link at the log could point at a key file: it is never followed.
  await symlink(path.join(dir, "providers.json"), logPath);
  const linked = spyFs();
  const viaLink = await detectMagpie({ env: {}, homeDir: home, fsImpl: linked.fsImpl });
  assert.equal(viaLink.log, "unreadable");
  assert.equal(viaLink.error, "not a regular file");
  assert.equal(linked.calls.some((call) => call.name === "open"), false);
  await rm(logPath);

  await writeFile(logPath, `${SYNTHETIC_LINES.join("\n")}\n`);
  await chmod(logPath, 0o000);
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (process.platform === "win32" || isRoot) {
    t.diagnostic("file modes are not enforced here; the EACCES case is skipped");
    return;
  }
  const locked = await detectMagpie({ env: {}, homeDir: home });
  assert.equal(locked.log, "unreadable");
  assert.equal(locked.error, "EACCES");
  assert.equal(locked.lines, null);
  const report = await runDoctor(doctorOptions(home));
  assert.equal(
    report.checks.find((check) => check.id === "magpie").summary,
    "detected at ~/.config/magpie: usage log cannot be counted (EACCES; support planned)",
  );
});

test("Magpie probe touches only the folder, usage.jsonl and usage-archive", async (t) => {
  const home = await makeHome(t);
  const dir = await makeMagpieDir(home);
  await writeFile(path.join(dir, "usage.jsonl"), `${SYNTHETIC_LINES.join("\n")}\n`);
  await mkdir(path.join(dir, "usage-archive"));
  // Related files the probe has no business with either.
  await writeFile(path.join(dir, "usage-feed.jsonl"), "{}\n");
  await writeFile(path.join(dir, "requests-v1.bin"), "x");

  const spy = spyFs();
  const found = await detectMagpie({ env: {}, homeDir: home, fsImpl: spy.fsImpl });
  assert.equal(found.lines, 3);

  const allowed = new Map([
    [dir, ["stat"]],
    [path.join(dir, "usage.jsonl"), ["lstat", "open"]],
    [path.join(dir, "usage-archive"), ["readdir"]],
  ]);
  assert.ok(spy.calls.length >= 4);
  for (const call of spy.calls) {
    assert.ok(
      allowed.get(call.target)?.includes(call.name),
      `unexpected ${call.name} on ${path.relative(home, call.target)}`,
    );
  }
  for (const name of [...KEY_FILES, "usage-feed.jsonl", "requests-v1.bin"]) {
    assert.equal(
      spy.calls.some((call) => path.basename(call.target) === name),
      false,
      `${name} must never be touched`,
    );
  }
  // The main folder is never listed, so the names of key files are not learned.
  assert.equal(spy.calls.some((call) => call.name === "readdir" && call.target === dir), false);
});
