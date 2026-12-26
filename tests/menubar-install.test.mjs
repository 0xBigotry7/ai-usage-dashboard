import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { installApp, readAppVersion, validateAppZip } from "../bin/menubar-install.mjs";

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

// Minimal stored ZIP builder for testing hostile Central Directory entries on every OS.
function buildRawZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, localName = name, content = "", unixMode = 0o100644 } of entries) {
    const localNameBuf = Buffer.from(localName, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const local = Buffer.alloc(30 + localNameBuf.length + dataBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(localNameBuf.length, 26);
    localNameBuf.copy(local, 30);
    dataBuf.copy(local, 30 + localNameBuf.length);
    localParts.push(local);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);
    offset += local.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("validateAppZip blocks Zip-Slip, absolute paths, symlinks, special files, and duplicates", async () => {
  const validPlist = {
    name: `${appName}/Contents/Info.plist`,
    content: "<key>CFBundleShortVersionString</key><string>1.0.0</string>",
  };
  const cases = [
    ["zip-slip", [validPlist, { name: `${appName}/../../evil.txt`, content: "x" }], /path traversal/],
    ["absolute", [validPlist, { name: "/tmp/evil.txt", content: "x" }], /unsafe entry path/],
    ["backslash", [validPlist, { name: `${appName}\\..\\evil.txt`, content: "x" }], /unsafe entry path/],
    ["null-byte", [validPlist, { name: `${appName}/Contents/a\0b`, content: "x" }], /unsafe entry path/],
    ["symlink", [validPlist, { name: `${appName}/Contents/link`, content: "/etc/passwd", unixMode: 0o120777 }], /symlink entry/],
    ["fifo", [validPlist, { name: `${appName}/Contents/pipe`, content: "", unixMode: 0o010644 }], /special file entry/],
    ["duplicate", [validPlist, validPlist], /Duplicate file entry/],
    ["outside", [validPlist, { name: "sibling.txt", content: "x" }], /unexpected entry outside/],
    ["polyglot-mismatch", [validPlist, { name: `${appName}/Contents/safe.txt`, localName: "../../evil.txt", content: "x" }], /Mismatched local and central header/],
  ];
  for (const [label, entries, pattern] of cases) {
    const zipPath = path.join(scratch, `hostile-${label}.zip`);
    await writeFile(zipPath, buildRawZip(entries));
    assert.throws(() => validateAppZip(zipPath, appName), pattern, label);
  }
});

test("installApp refuses to overwrite a pre-planted symlink at appPath", macOnly, async () => {
  const applications = await mkdtemp(path.join(scratch, "symlink-apps-"));
  const victim = await mkdtemp(path.join(scratch, "victim-"));
  const appPath = path.join(applications, appName);
  await symlink(victim, appPath);
  const zipPath = await zipOf("1.2.3");
  assert.throws(() => installApp({ zipPath, appPath }), /Refusing to overwrite symlink/);
});
