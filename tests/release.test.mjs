import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverTests, testEnvironment } from "../scripts/run-tests.mjs";

// Agreements between files that nothing else holds together: each is easy to
// break from one side, and a release is the first place it would show.
const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");

test("npm test runs all source and Worker tests, then checks the build", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  assert.equal(scripts.test, "npm run test:unit && npm run build && npm run test:built");
  assert.equal(scripts["test:unit"], "node scripts/run-tests.mjs unit");
  assert.equal(scripts["test:built"], "npm run verify:package && node scripts/run-tests.mjs built");
  const { unit, built } = discoverTests();
  assert.ok(unit.length > 20);
  for (const dir of ["tests", "worker"]) {
    const files = await readdir(new URL(`../${dir}/`, import.meta.url), { recursive: true });
    for (const file of files.filter(name => name.endsWith(".test.mjs"))) {
      const path = dir + "/" + file;
      assert.notEqual(unit.includes(path), built.includes(path), path);
    }
  }
  for (const file of ["tests/billing-cycle.test.mjs", "tests/reset-events.test.mjs",
    "worker/resets/evidence.test.mjs", "worker/resets/forecast.test.mjs", "worker/resets/ingest.test.mjs"]) {
    assert.ok(unit.includes(file), file);
  }
  for (const name of ["cli-start", "rendered-html", "web-runtime"]) {
    assert.ok(built.includes(`tests/${name}.test.mjs`), name);
  }
});

test("nested suites are discovered once and generated or installed copies are ignored", async t => {
  const dir = await mkdtemp(join(tmpdir(), "usage-suites-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ["tests/nested/unit.test.mjs", "worker/other/a.test.mjs", "app/page.built.test.mjs",
    "worker/node_modules/pkg/example.test.mjs", "dist/client/copy.test.mjs", ".cache/another.test.mjs"]) {
    const target = join(dir, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "");
  }
  assert.deepEqual(discoverTests(dir), {
    unit: ["tests/nested/unit.test.mjs", "worker/other/a.test.mjs"],
    built: ["app/page.built.test.mjs"],
  });
});

test("tests see an empty home, and nothing that leads to the developer's own", async t => {
  const kept = { PATH: "/bin", HTTPS_PROXY: "http://127.0.0.1:1", USAGE_HUB_TARBALL: "a.tgz" };
  assert.deepEqual(testEnvironment("/empty", {
    ...kept, HOME: "/real", CLAUDE_CONFIG_DIR: "/real/.claude", CODEX_HOME: "/real/.codex", KIMI_CODE_HOME: "/real/.kimi-code",
    XDG_DATA_HOME: "/real/.local/share", USAGE_HUB_DB: "/real/.usage-hub/usage.db", DEEPSEEK_API_KEY: "synthetic",
  }), { ...kept, HOME: "/empty", USERPROFILE: "/empty" });

  const dir = await mkdtemp(join(tmpdir(), "usage-home-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = join(dir, "probe.test.mjs");
  await writeFile(probe, `import { deepEqual } from "node:assert/strict"; import { readdirSync } from "node:fs";
    import { homedir } from "node:os"; import test from "node:test";
    test("home", () => deepEqual(readdirSync(homedir()), []));`);
  // Fails where the probe is run in the home it was given, because it lies there.
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/run-tests.mjs", import.meta.url)), "unit", probe], {
    env: { ...process.env, HOME: dir, NODE_TEST_CONTEXT: undefined }, stdio: "pipe",
  });
});

test("CI and release use the same package check, with the app required at prepack", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  assert.equal(scripts.prepack, "node scripts/verify-package-contents.mjs");
  assert.equal(scripts["verify:package"], scripts.prepack + " --web");
  const ci = await read(".github/workflows/ci.yml");
  assert.match(ci, /run: npm run check/);
  assert.match(scripts.check, /&& npm test$/);
});

test("builds use a supported Wrangler runtime and the packed CLI keeps its lower minimum", async () => {
  const { engines } = JSON.parse(await read("package.json"));
  const { packages } = JSON.parse(await read("package-lock.json"));
  const toolMinimum = packages["node_modules/wrangler"].engines.node.match(/^>=(\d+\.\d+\.\d+)$/)[1];
  const ci = await read(".github/workflows/ci.yml");
  assert.ok(ci.includes(`node-version: ["${toolMinimum}"`));
  assert.ok(ci.includes(`node-version: "${engines.node.slice(2)}"`));
  assert.ok(ci.includes("node --test tests/cli-start.test.mjs"));
  for (const name of ["macos", "macos-package-proof", "release"]) {
    const workflow = await read(`.github/workflows/${name}.yml`);
    assert.ok(workflow.includes(`node-version: "${toolMinimum}"`), name);
  }
});

test("a release ships the app under the names installed copies look for", async () => {
  const [, prefix, suffix] = (await read("apps/macos-menu-bar/Sources/UsageMenuBar/Updater.swift"))
    .match(/name\.hasPrefix\("([^"]+)"\) && \$0\.name\.hasSuffix\("([^"]+)"\)/);
  const [, asset] = (await read("scripts/package-app.sh")).match(/^asset="([^"]+)"$/m);
  const name = asset.replace("${version}", "1.2.3");
  assert.ok(name.startsWith(prefix) && name.endsWith(suffix), `${name} is not ${prefix}…${suffix}`);
  for (const workflow of ["release", "macos-package-proof"]) {
    assert.match(await read(`.github/workflows/${workflow}.yml`), /scripts\/package-app\.sh /, workflow);
  }
});

test("Finder can show BurnRings although the app keeps its first file name", async () => {
  const script = await read("scripts/build-menu-bar.mjs");
  const [, file] = script.match(/"dist",\s+"([^"]+)\.app"/);
  const [, name] = script.match(/<key>CFBundleDisplayName<\/key>\s+<string>([^<]+)<\/string>/);
  // macOS ignores the localized name when this one is not the file's.
  assert.equal(name, file);
  assert.match(script, /<key>LSHasLocalizedDisplayName<\/key>\s+<true\/>/);
  assert.match(script, /"en\.lproj", "InfoPlist\.strings"\),\s+'CFBundleDisplayName = "BurnRings";/);
});

test("the release workflow has the name that makes its app a released build", async () => {
  const [, name] = (await read(".github/workflows/release.yml")).match(/^name: (.+)$/m);
  const [, released] = (await read("scripts/build-menu-bar.mjs")).match(/GITHUB_WORKFLOW === "([^"]+)"/);
  assert.equal(name, released);
});
