import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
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
async function install(args, sandbox, { file = script, ...more } = {}) {
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: path.join(sandbox, "unused-home"),
    BURNRINGS_HOME: path.join(sandbox, "home"),
    BURNRINGS_INSTALL_DIR: path.join(sandbox, "apps"),
    ...more,
  };
  try {
    const { stdout, stderr } = await run("/bin/sh", [file, ...args], { env });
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

  // The collector is known by the words the app starts it with.
  assert.match(swift, /process\.arguments = \[\s+"--enable-source-maps",\s+collectorURL\.path,\s+\]/);
  assert.ok(source.includes('WORDS=" --enable-source-maps $1/Contents/Resources/collector/server.mjs"'));
});

test("another system is told so, and nothing is fetched", { skip: process.platform === "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const { code, stderr } = await install([], sandbox);
  assert.equal(code, 1);
  assert.equal(stderr, "BurnRings was not installed: this installer is for macOS. On Linux, run: npx burnrings@latest\n");
});

// On some lines a large download breaks in the middle every other time. The
// script's own `download`, from a server here that hangs up after 80 KB.
test("a download that breaks in the middle goes on from there", { skip: process.platform !== "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  const at = (name) => path.join(sandbox, name);
  await writeFile(at("names"), "[req]\ndistinguished_name=n\nx509_extensions=e\nprompt=no\n[n]\nCN=localhost\n[e]\nsubjectAltName=DNS:localhost\n");
  await run("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", at("names"), "-keyout", at("key"), "-out", at("cert")]);
  const body = Array.from({ length: 40_000 }, (_, i) => String(i).padStart(5, "0")).join("");
  const asked = [];
  const server = createServer({ key: await readFile(at("key")), cert: await readFile(at("cert")) }, (request, response) => {
    asked.push(request.url);
    // This one always begins at the start, and hangs up once.
    const whole = request.url === "/whole.zip";
    if (request.url !== "/app.zip" && !whole) return response.writeHead(404).end();
    const from = whole ? 0 : Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
    response.writeHead(from ? 206 : 200, {
      "content-length": body.length - from,
      ...(from && { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` }),
    });
    const part = whole && asked.length > 1 ? body : body.slice(from, from + 80_000);
    if (from + part.length === body.length) response.end(part);
    else response.write(part, () => response.destroy());
  });
  t.after(async () => {
    server.close();
    await rm(sandbox, { recursive: true, force: true });
  });
  await once(server.listen(0, "localhost"), "listening");

  // The curl of macOS 27.3, 8.14.1, forgets a failure if it was told to --retry
  // and didn't: it ends with 0. This gives the curl of any Mac the same fault.
  await writeFile(at("curl"), `#!/bin/sh
    /usr/bin/curl "$@" && exit
    code=$?
    case " $* " in *" --retry "[1-9]*) exit 0 ;; esac
    exit "$code"\n`, { mode: 0o755 });
  // The seconds between two tries are only counted.
  await writeFile(at("part.sh"), source.replace(/main "\$@"\n$/, 'sleep() { printf "%$1s" "" >>"$HOME/slept"; }\ndownload "$1" "$2"\n'));
  const download = (name) => run("/bin/sh", [at("part.sh"), `https://localhost:${server.address().port}/${name}`, at(name)], {
    env: { PATH: `${sandbox}:/usr/bin:/bin`, HOME: sandbox, CURL_CA_BUNDLE: at("cert") },
  });
  await download("app.zip");
  assert.equal(await readFile(at("app.zip"), "utf8"), body);
  // What the server says it doesn't have isn't asked for ten times.
  asked.length = 0;
  await assert.rejects(download("none.zip"));
  assert.deepEqual(asked, ["/none.zip", "/none.zip", "/none.zip"]);
  // A server that can't go on in the middle: curl refuses, and it starts again.
  asked.length = 0;
  await download("whole.zip");
  assert.equal(await readFile(at("whole.zip"), "utf8"), body);
  assert.equal(asked.length, 3);

  // How often curl is started and how long the script waits, by what curl ends
  // with. 28 comes after more than a minute of silence, so not ten times. 6 is
  // a Mac without a network, which may be back soon.
  for (const [code, ...expected] of [[6, 10, 39], [22, 3, 2], [28, 3, 2], [56, 10, 9]]) {
    await writeFile(at("curl"), `#!/bin/sh\nprintf x >>"$HOME/tries"\nexit ${code}\n`, { mode: 0o755 });
    await writeFile(at("slept"), "");
    await assert.rejects(download("app.zip"));
    const [tries, slept] = await Promise.all(["tries", "slept"].map((name) => readFile(at(name), "utf8")));
    assert.deepEqual([tries.length, slept.length], expected, `after curl's ${code}`);
    await rm(at("tries"));
  }
});

// The app's collector writes its cache as it ends. Deleted before that, the
// folder came back.
test("--uninstall --purge waits for the collector, so nothing comes back", { skip: process.platform !== "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  const collector = path.join(sandbox, "apps", setting("APP_NAME"), "Contents", "Resources", "collector", "server.mjs");
  const data = path.join(sandbox, "home", ".usage-hub");
  await mkdir(path.dirname(collector), { recursive: true });
  await writeFile(collector, `import { mkdirSync } from "node:fs";
    process.on("SIGTERM", () => setTimeout(() => { mkdirSync(${JSON.stringify(path.join(data, "cache"))}, { recursive: true }); process.exit(); }, 400));
    setInterval(() => {}, 1000);
    console.log("running");`);
  const child = spawn(process.execPath, ["--enable-source-maps", collector], { stdio: ["ignore", "pipe", "inherit"] });
  // Somebody reading that file is no collector, and is left alone.
  const reader = spawn("/usr/bin/tail", ["-n", "1", "-f", collector], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => {
    child.kill("SIGKILL");
    reader.kill("SIGKILL");
    await rm(sandbox, { recursive: true, force: true });
  });
  await Promise.all([once(child.stdout, "data"), once(reader.stdout, "data")]);

  const { code, stderr } = await install(["--uninstall", "--purge"], sandbox);
  assert.equal(code, 0, stderr);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.exitCode, 0, "the collector is still running");
  assert.equal(reader.signalCode, null, "another program was told to stop");
  assert.equal(await exists(data), false);
});

// The Mac app puts one line into Claude Code's settings by itself. They are
// another program's, so the script leaves them alone, and says so.
test("--uninstall says when the app's line stays in Claude Code's settings", { skip: process.platform !== "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const claude = path.join(sandbox, "home", ".claude");
  const settings = path.join(claude, "settings.json");
  const about = /stays in .*\/home\/\.claude\/settings\.json: statusLine/;
  await mkdir(claude, { recursive: true });
  for (const [line, said] of [
    ["if [ -r ~/.usage-hub/claude-statusline.sh ]; then sh ~/.usage-hub/claude-statusline.sh; else cat; fi 2>/dev/null >/dev/null", true],
    ["~/bin/my-line.sh", false],
  ]) {
    const before = JSON.stringify({ statusLine: { type: "command", command: line } });
    await writeFile(settings, before);
    const { code, stdout, stderr } = await install(["--uninstall", "--purge"], sandbox);
    assert.equal(code, 0, stderr);
    assert.equal(about.test(stdout), said, stdout);
    assert.equal(await readFile(settings, "utf8"), before);
  }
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
  await writeFile(path.join(data, "local-key"), "0".repeat(64));
  await writeFile(path.join(sandbox, "apps", "Other.app"), "");

  const removed = await install(["--uninstall"], sandbox);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(await exists(app), false);
  assert.equal(await exists(path.join(data, "node")), false);
  assert.equal(await exists(path.join(data, "local-key")), false);
  assert.equal(await readFile(path.join(data, "env"), "utf8"), "KEPT=1\n");
  assert.equal(await exists(logs), true);
  assert.equal(await exists(path.join(sandbox, "apps", "Other.app")), true);
  assert.match(removed.stdout, /Settings and history stay in .*--uninstall --purge\n$/);

  // A second time there is nothing to remove, and that is not a failure.
  const again = await install(["--uninstall"], sandbox);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /^No BurnRings app was found\.\n/);

  // A folder that cannot be written, as after a start with sudo, is no reason to stop.
  await writeFile(path.join(data, "local-key"), "0".repeat(64));
  await chmod(data, 0o500);
  const locked = await install(["--uninstall"], sandbox);
  await chmod(data, 0o700);
  assert.deepEqual([locked.code, locked.stderr], [0, ""]);
  assert.match(locked.stdout, /Settings and history stay in .*--uninstall --purge\n$/);

  const purged = await install(["--uninstall", "--purge"], sandbox);
  assert.equal(purged.code, 0, purged.stderr);
  assert.equal(await exists(data), false);
  assert.equal(await exists(logs), false);
  assert.equal(await exists(path.join(sandbox, "home")), true);
});

test("--uninstall says so when the app cannot be removed", { skip: process.platform !== "darwin" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  const apps = path.join(sandbox, "apps");
  const app = path.join(apps, setting("APP_NAME"));
  await mkdir(app, { recursive: true });
  await chmod(apps, 0o555);
  t.after(async () => {
    await chmod(apps, 0o755);
    await rm(sandbox, { recursive: true, force: true });
  });
  const { code, stderr } = await install(["--uninstall"], sandbox);
  assert.equal(code, 1);
  assert.equal(stderr, `BurnRings was not removed: ${apps} cannot be written by this user, so ${app} stays.\n`);
});

// The whole script with a made-up release: curl takes it from a folder, and
// what would be opened is only noted. Opening an app that is running brings the
// old copy to the front, whatever lies on the disk by then.
test("a copy that was running is replaced and not opened", { skip: process.platform !== "darwin" || process.arch !== "arm64" }, async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "burnrings-install-test-"));
  const at = (...names) => path.join(sandbox, ...names);
  const app = at("apps", setting("APP_NAME"));
  const program = (folder) => at(folder, setting("APP_NAME"), "Contents", "MacOS", setting("APP_EXECUTABLE"));
  let old;
  t.after(async () => {
    old?.kill("SIGKILL");
    await rm(sandbox, { recursive: true, force: true });
  });
  const bundle = async (folder, version) => {
    await mkdir(path.dirname(program(folder)), { recursive: true });
    await writeFile(at(folder, setting("APP_NAME"), "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict>
        <key>CFBundleExecutable</key><string>${setting("APP_EXECUTABLE")}</string>
        <key>CFBundleIdentifier</key><string>${setting("BUNDLE_ID")}</string>
        <key>CFBundleShortVersionString</key><string>${version}</string>
      </dict></plist>`);
  };

  await bundle("made", "9.9.9");
  await copyFile("/usr/bin/true", program("made"));
  await run("/usr/bin/codesign", ["--force", "--sign", "-", at("made", setting("APP_NAME"))]);
  const asset = `${setting("ASSET_PREFIX")}9.9.9${setting("ASSET_SUFFIX")}`;
  await mkdir(at("release"));
  await run("/usr/bin/ditto", ["-c", "-k", "--keepParent", at("made", setting("APP_NAME")), at("release", asset)]);
  const sum = createHash("sha256").update(await readFile(at("release", asset))).digest("hex");
  await writeFile(at("release", `${asset}.sha256`), `${sum}  ${asset}\n`);
  await mkdir(at("bin"));
  await writeFile(at("bin", "curl"), `#!/bin/sh
    while [ "$#" -gt 1 ]; do [ "$1" != "--output" ] || to=$2; shift; done
    cp "${at("release")}/\${1##*/}" "$to"\n`, { mode: 0o755 });
  await mkdir(at("home", ".usage-hub", "node", "bin"), { recursive: true });
  await writeFile(at("home", ".usage-hub", "node", "bin", "node"), "#!/bin/sh\necho v24.24.0\n", { mode: 0o755 });
  const noted = source.replace('/usr/bin/open "$app"', 'printf %s "$app" >"$home/opened"');
  assert.ok(!noted.includes("/usr/bin/open"));
  await writeFile(at("noted.sh"), noted);
  const update = () => install([], sandbox, {
    file: at("noted.sh"), PATH: `${at("bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, BURNRINGS_VERSION: "9.9.9", BURNRINGS_ASSUME_NO_NODE: "1",
  });

  await bundle("apps", "1.0.0");
  await symlink(process.execPath, program("apps"));
  old = spawn(program("apps"), ["-e", "console.log('running'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "inherit"] });
  await once(old.stdout, "data");
  const replaced = await update();
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.match(replaced.stdout, /^Installed BurnRings 9\.9\.9 in /m);
  assert.match(replaced.stdout, /\nAn older copy is still running: quit BurnRings and open it again to use 9\.9\.9\.\n$/);
  assert.doesNotMatch(replaced.stdout, /BurnRings is open/);
  assert.equal(await exists(at("home", "opened")), false);
  assert.deepEqual([old.exitCode, old.signalCode], [null, null]);

  // Nothing is running: it is opened, and that is the last thing said.
  old.kill();
  await once(old, "exit");
  await rm(app, { recursive: true });
  const first = await update();
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /\nBurnRings is open\. [^\n]+\n$/);
  assert.equal(await readFile(at("home", "opened"), "utf8"), app);
});
