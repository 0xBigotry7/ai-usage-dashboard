import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verifyPackage } from "../scripts/verify-package-contents.mjs";

const cache = mkdtempSync(join(tmpdir(), "usage-pack-npm-"));
const previousCache = process.env.npm_config_cache;
process.env.npm_config_cache = cache;
test.after(() => {
  if (previousCache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = previousCache;
  rmSync(cache, { recursive: true, force: true });
});

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const runtime = pkg.files.filter(name => /^(bin|collector)\//.test(name));

// Use the project's actual npm rules but never copy any developer's code,
// history, build output or settings into a test archive.
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "usage-pack-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  function put(name, body = "fixture") {
    const target = join(directory, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
  put("package.json", JSON.stringify(pkg));
  for (const name of [
    ...runtime, "LICENSE", "README.md", "README.zh-CN.md", "THIRD_PARTY_NOTICES.md", "public/brands/sample.svg",
    "dist/server/prerendered-routes/index.html", "dist/server/prerendered-routes/display.html",
    "dist/client/favicon.svg", "dist/client/og.png", "dist/client/brands/sample.svg",
    "dist/client/_next/static/css/main.css", "dist/client/_next/static/chunks/main.js",
  ]) put(name);

  const sources = [["codex", "USAGE_HUB_CODEX_BIN"], ["grok", "USAGE_HUB_GROK_BIN"],
    ["antigravity", "USAGE_HUB_AGY_BIN"]].map(([id, key]) => {
    put(`collector/providers/${id}.mjs`, key);
    return { id, fields: [{ key, kind: "executable" }] };
  });
  put("collector/desktop-sources.json", JSON.stringify(sources));
  put("collector/providers/index.mjs", JSON.stringify(sources.map(source => source.id)));
  for (const file of ["UsageMenuBarApp.swift", "WindowSidebar.swift"]) {
    put("apps/macos-menu-bar/Sources/UsageMenuBar/" + file,
      '@AppStorage("League.feature.enabled") private var leagueEnabled = false');
  }

  function zip({ version = pkg.version, extra } = {}) {
    const bundle = "AI Usage Dashboard Menu Bar.app";
    const base = bundle + "/Contents/";
    for (const name of ["MacOS/UsageMenuBar", "Resources/AppIcon.icns", "_CodeSignature/CodeResources",
      "PlugIns/QuotaWidget.appex/Contents/MacOS/QuotaWidget", "PlugIns/QuotaWidget.appex/Contents/Info.plist",
      "PlugIns/QuotaWidget.appex/Contents/_CodeSignature/CodeResources"]) put(base + name);
    put(base + "Resources/en.lproj/InfoPlist.strings");
    put(base + "Info.plist", `<key>CFBundleShortVersionString</key><string>${version}</string>`);
    for (const name of [...runtime.filter(file => file.startsWith("collector/")), "LICENSE",
      "THIRD_PARTY_NOTICES.md"]) put(base + "Resources/" + name, readFileSync(join(directory, name)));
    for (const place of ["", "PlugIns/QuotaWidget.appex/Contents/"]) put(base + place + "Resources/brands/sample.svg");
    put(base + "Resources/package.json", JSON.stringify(pkg));
    if (extra) put(base + extra);
    mkdirSync(join(directory, "prebuilt"), { recursive: true });
    execFileSync("zip", ["-qr", "prebuilt/menubar.zip", bundle], { cwd: directory });
  }
  return { directory, put, zip };
}

test("the npm manifest lists individual runtime files and only one prebuilt archive", () => {
  assert.ok(runtime.length > 20);
  for (const file of runtime) assert.match(file, /^(bin|collector)\/(?:[\w-]+\/)*[\w.-]+\.[\w]+$/);
  for (const file of ["bin/cli.mjs", "bin/doctor.mjs", "bin/status.mjs", "collector/server.mjs", "collector/billing-cycle.mjs", "collector/reset-events.mjs"]) {
    assert.ok(runtime.includes(file), file);
  }
  assert.deepEqual(pkg.files.filter(file => file.startsWith("prebuilt")), ["prebuilt/menubar.zip"]);
});

test("npm's actual dry run omits settings, server code and development artifacts", t => {
  const { directory, put } = fixture(t);
  const omitted = [
    ".env", ".private/sample.mjs", "worker/resets/worker.mjs", "prebuilt/archive.zip",
    "dist/client/.vite/manifest.json", "dist/client/_headers", "dist/client/vinext-client-entry-manifest.json",
    "dist/server/main.js", "dist/AI Usage Dashboard Menu Bar.app/Contents/MacOS/UsageMenuBar",
  ];
  for (const file of omitted) put(file);
  const manifest = "dist/client/_next/static/12345678-1234-4123-8123-123456789abc/_buildManifest.js";
  put(manifest);
  const packed = verifyPackage(directory, { webOnly: true });
  assert.ok(packed.has(manifest));
  for (const file of omitted) assert.ok(!packed.has(file), file);
  assert.throws(() => verifyPackage(directory), /prebuilt\/menubar.zip/);
});

test("an unexpected runtime file or link blocks both web and incomplete packs", t => {
  const { directory, put } = fixture(t);
  put("collector/providers/local-only.mjs");
  for (const options of [{ webOnly: true }, { allowIncomplete: true }]) {
    assert.throws(() => verifyPackage(directory, options), /Unexpected runtime file/);
  }
  const target = join(directory, "collector/providers/local-only.mjs");
  rmSync(target);
  symlinkSync("server.mjs", target);
  assert.throws(() => verifyPackage(directory), /Unexpected runtime file/);
});

test("replacing a provider in place or enabling League by default blocks packaging", t => {
  const { directory, put } = fixture(t);
  put("collector/providers/grok.mjs", "replacement adapter");
  assert.throws(() => verifyPackage(directory, { allowIncomplete: true }), /public grok CLI/);
  put("collector/providers/grok.mjs", "USAGE_HUB_GROK_BIN");
  put("apps/macos-menu-bar/Sources/UsageMenuBar/WindowSidebar.swift",
    '@AppStorage("League.feature.enabled") private var leagueEnabled = true');
  assert.throws(() => verifyPackage(directory, { webOnly: true }), /BurnBoard must be opt-in/);
});

test("a missing page or a source map in a generated directory prevents a web check", t => {
  const { directory, put } = fixture(t);
  rmSync(join(directory, "dist/server/prerendered-routes/display.html"));
  assert.throws(() => verifyPackage(directory, { webOnly: true }), /display.html/);
  put("dist/client/_next/static/chunks/main.js.map");
  assert.throws(() => verifyPackage(directory, { webOnly: true }), /Unexpected npm package entry/);
});

test("the zip must carry the very same public collector as the CLI", t => {
  const { directory, put, zip } = fixture(t);
  zip();
  assert.ok(verifyPackage(directory).has("prebuilt/menubar.zip"));
  put("collector/server.mjs", "changed after the app build");
  assert.throws(() => verifyPackage(directory), /Outdated collector\/server.mjs/);
});

test("a stale version or an additional app resource cannot pass an incomplete pack", t => {
  const old = fixture(t);
  old.zip({ version: "0.0.0-old" });
  assert.throws(() => verifyPackage(old.directory, { allowIncomplete: true }), /holds version/);
  const extra = fixture(t);
  extra.zip({ extra: "Resources/collector/extra.mjs" });
  assert.throws(() => verifyPackage(extra.directory, { allowIncomplete: true }), /Unexpected entry/);

  const linked = fixture(t);
  linked.zip();
  const bundle = "AI Usage Dashboard Menu Bar.app";
  symlinkSync("/etc/passwd", join(linked.directory, bundle, "Contents", "Resources", "escape.link"));
  rmSync(join(linked.directory, "prebuilt", "menubar.zip"));
  execFileSync("zip", ["-qry", "prebuilt/menubar.zip", bundle], { cwd: linked.directory });
  assert.throws(() => verifyPackage(linked.directory, { allowIncomplete: true }), /symlink entry/);
});
