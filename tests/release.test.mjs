import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

// Agreements between files that nothing else holds together: each is easy to
// break from one side, and a release is the first place it would show.
const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");

test("npm test runs every test file there is", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  const files = (await readdir(new URL(".", import.meta.url))).filter((name) => name.endsWith(".test.mjs"));
  assert.ok(files.length > 20);
  for (const file of files) {
    assert.ok(scripts.test.includes(`tests/${file} `) || scripts.test.endsWith(`tests/${file}`), `${file} is not in the test script`);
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

test("the release workflow has the name that makes its app a released build", async () => {
  const [, name] = (await read(".github/workflows/release.yml")).match(/^name: (.+)$/m);
  const [, released] = (await read("scripts/build-menu-bar.mjs")).match(/GITHUB_WORKFLOW === "([^"]+)"/);
  assert.equal(name, released);
});
