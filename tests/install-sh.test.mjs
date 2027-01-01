import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// install.sh, as far as it goes without the network: its options, what it
// removes, and the names and versions it has to share with the rest of the
// project. A download is never made here.
const root = fileURLToPath(new URL("..", import.meta.url));
const script = path.join(root, "install.sh");
const run = promisify(execFile);
const source = await readFile(script, "utf8");
const setting = (name) => source.match(new RegExp(`^${name}="([^"]*)"$`, "m"))?.[1];

// Both folders are given, so nothing of the person running the tests is touched.
async function install(args, sandbox) {
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: path.join(sandbox, "unused-home"),
    BURNRINGS_HOME: path.join(sandbox, "home"),
    BURNRINGS_INSTALL_DIR: path.join(sandbox, "apps"),
  };
  try {
    const { stdout, stderr } = await run("/bin/sh", [script, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

const exists = (file) => stat(file).then(() => true, () => false);

test("the script parses as plain sh and refuses what it does not know", async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  await run("/bin/sh", ["-n", script]);

  const unknown = await install(["--bogus"], sandbox);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /^BurnRings was not installed: unknown option --bogus\./);
  const purge = await install(["--purge"], sandbox);
  assert.equal(purge.code, 1);
  assert.equal(purge.stderr, "BurnRings was not installed: --purge goes with --uninstall.\n");
  const help = await install(["--help"], sandbox);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--uninstall/);
  assert.equal(await exists(sandbox + "/apps"), false);
});

test("the names and versions it shares with the app are the app's", async () => {
  const engines = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).engines.node;
  assert.equal(`>=${setting("NODE_FLOOR")}`, engines);
  const swift = await readFile(
    path.join(root, "apps/macos-menu-bar/Sources/UsageMenuBar/UsageMenuBarApp.swift"),
    "utf8",
  );
  const [major, minor, patch] = setting("NODE_FLOOR").split(".");
  assert.ok(swift.includes(`NodeVersion(major: ${major}, minor: ${minor}, patch: ${patch})`));
  // The app fetches the same Node.js to the same place when it is opened first.
  const own = await readFile(
    path.join(root, "apps/macos-menu-bar/Sources/UsageMenuBar/PrivateNode.swift"),
    "utf8",
  );
  assert.ok(own.includes('"\\(home)/.usage-hub/node"') && own.includes('privateNodeFolder(home: home) + "/bin/node"'));
  assert.match(source, /^ {2}data="\$home\/\.usage-hub"\n {2}private_node="\$data\/node"$/m);
  const releases = [...own.matchAll(/version: "([^"]+)", platform: "([^"]+)",\s+sha256: "([0-9a-f]{64})", bytes: ([0-9_]+)\)/g)]
    .map(([, version, platform, sum]) => ({ version, platform, sum }));
  assert.deepEqual(releases.map(({ platform }) => platform), ["darwin-arm64", "darwin-x64"]);
  assert.ok(releases.every(({ version }) => version === setting("NODE_VERSION")));
  assert.equal(releases[0].sum, setting("NODE_SHA256"));
  assert.notEqual(releases[1].sum, releases[0].sum);
  assert.ok(own.includes('URL(string: "https://nodejs.org/dist/")'));
  // A Node.js one of them finds and the other does not would be fetched for nothing.
  const looked = source.match(/for candidate in \\\n([\s\S]*?); do/)[1].replace(/["\\]/g, "").replaceAll("/*/", "/").replaceAll("node@*", "node@");
  for (const place of [
    "/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/local/bin/node", "/opt/homebrew/opt/node@", "/usr/local/opt/node@",
    "$home/.nvm/versions/node", "$home/.local/share/mise/installs/node", "$home/.asdf/installs/nodejs",
    "$home/.volta/tools/image/node", "$home/.nodenv/versions", "$home/.local/share/fnm/node-versions",
    "$home/Library/Application Support/fnm/node-versions",
  ]) {
    assert.ok(looked.includes(place), `install.sh does not look in ${place}`);
    const inSwift = place.includes("/opt/node@") ? place.replace("/node@", "") : place.replace("$home", "\\(home)");
    assert.ok(swift.includes(`"${inSwift}"`), `the app does not look in ${place}`);
  }

  // The pinned Node.js can run the collector, and its sum is a SHA-256.
  const pinned = setting("NODE_VERSION").split(".").map(Number);
  const floor = setting("NODE_FLOOR").split(".").map(Number);
  assert.ok(pinned[0] > floor[0] || (pinned[0] === floor[0] && pinned[1] >= floor[1]));
  assert.match(setting("NODE_SHA256"), /^[0-9a-f]{64}$/);

  // The release asset, as scripts/package-app.sh names it and the updater finds it.
  const packaging = await readFile(path.join(root, "scripts/package-app.sh"), "utf8");
  assert.ok(packaging.includes(`asset="${setting("ASSET_PREFIX")}\${version}${setting("ASSET_SUFFIX")}"`));
  assert.ok(packaging.includes(`app="dist/${setting("APP_NAME")}"`));
  const updater = await readFile(
    path.join(root, "apps/macos-menu-bar/Sources/UsageMenuBar/Updater.swift"),
    "utf8",
  );
  assert.ok(updater.includes(`hasPrefix("${setting("ASSET_PREFIX")}")`));
  const build = await readFile(path.join(root, "scripts/build-menu-bar.mjs"), "utf8");
  assert.ok(build.includes(`<string>${setting("BUNDLE_ID")}</string>`));
  assert.ok(build.includes(`<string>${setting("APP_EXECUTABLE")}</string>`));
});

test("another system is told so, and nothing is fetched", { skip: process.platform === "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const { code, stderr } = await install([], sandbox);
  assert.equal(code, 1);
  assert.equal(stderr, "BurnRings was not installed: this installer is for macOS. On Linux, run: npx burnrings@latest\n");
});

test("--uninstall removes the app and the private Node.js, and --purge the rest", { skip: process.platform !== "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const app = path.join(sandbox, "apps", setting("APP_NAME"));
  const data = path.join(sandbox, "home", ".usage-hub");
  const logs = path.join(sandbox, "home", "Library", "Logs", "AIUsageDashboard");
  await mkdir(path.join(app, "Contents"), { recursive: true });
  await mkdir(path.join(data, "node", "bin"), { recursive: true });
  await mkdir(logs, { recursive: true });
  await writeFile(path.join(data, "env"), "KEPT=1\n");
  await writeFile(path.join(sandbox, "apps", "Other.app"), "");

  const removed = await install(["--uninstall"], sandbox);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(await exists(app), false);
  assert.equal(await exists(path.join(data, "node")), false);
  assert.equal(await readFile(path.join(data, "env"), "utf8"), "KEPT=1\n");
  assert.equal(await exists(logs), true);
  assert.equal(await exists(path.join(sandbox, "apps", "Other.app")), true);
  assert.match(removed.stdout, /Settings and history stay in .*--uninstall --purge\n$/);

  // A second time there is nothing to remove, and that is not a failure.
  const again = await install(["--uninstall"], sandbox);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /^No BurnRings app was found\.\n/);

  const purged = await install(["--uninstall", "--purge"], sandbox);
  assert.equal(purged.code, 0, purged.stderr);
  assert.equal(await exists(data), false);
  assert.equal(await exists(logs), false);
  assert.equal(await exists(path.join(sandbox, "home")), true);
});
