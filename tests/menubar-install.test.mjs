import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { installApp, readAppVersion } from "../bin/menubar-install.mjs";

// ditto, which packs and unpacks the app, is part of macOS.
const macOnly = { skip: process.platform !== "darwin" && "needs macOS" };
const appName = "AI Usage Dashboard Menu Bar.app";

const scratch = await mkdtemp(path.join(tmpdir(), "usage-menubar-test-"));
test.after(() => rm(scratch, { recursive: true, force: true }));

// A bundle with nothing in it but the version it claims.
async function bundle(folder, version) {
  const app = path.join(folder, appName);
  await mkdir(path.join(app, "Contents"), { recursive: true });
  await writeFile(
    path.join(app, "Contents", "Info.plist"),
    `<plist><dict><key>CFBundleShortVersionString</key>\n<string>${version}</string></dict></plist>\n`,
  );
  return app;
}

async function zipOf(version) {
  const folder = await mkdtemp(path.join(scratch, "build-"));
  const zipPath = path.join(folder, "menubar.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", await bundle(folder, version), zipPath]);
  return zipPath;
}

test("the app is unpacked into a folder that does not exist yet, and replaces an older one", macOnly, async () => {
  const applications = path.join(await mkdtemp(path.join(scratch, "home-")), "Applications");
  const appPath = path.join(applications, appName);
  assert.equal(readAppVersion(appPath), null);

  installApp({ zipPath: await zipOf("1.2.3"), appPath });
  assert.equal(readAppVersion(appPath), "1.2.3");

  installApp({ zipPath: await zipOf("1.3.0"), appPath });
  assert.equal(readAppVersion(appPath), "1.3.0");
  assert.deepEqual(await readdir(applications), [appName], "nothing is left beside it");
});

test("a zip that cannot be unpacked, or holds something else, leaves the installed app alone", macOnly, async () => {
  const applications = await mkdtemp(path.join(scratch, "applications-"));
  const appPath = await bundle(applications, "1.2.3");

  const damaged = path.join(scratch, "damaged.zip");
  await writeFile(damaged, "not a zip");
  const other = path.join(scratch, "other.zip");
  const folder = await mkdtemp(path.join(scratch, "other-"));
  await writeFile(path.join(folder, "notes.txt"), "no app here\n");
  execFileSync("/usr/bin/ditto", ["-c", "-k", folder, other]);

  for (const zipPath of [damaged, other]) {
    assert.throws(() => installApp({ zipPath, appPath }));
    assert.equal(readAppVersion(appPath), "1.2.3", zipPath);
    assert.deepEqual(await readdir(applications), [appName], zipPath);
  }
});
