// prepack runs before npm writes a tarball. CI can verify the same file list
// on Linux with --web, where only the macOS zip may be absent.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAppZip, versionInPlist } from "../bin/menubar-install.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const app = "AI Usage Dashboard Menu Bar.app/Contents/";
const zipPath = "prebuilt/menubar.zip";
const pages = ["index", "display"].map(name => `dist/server/prerendered-routes/${name}.html`);
const notices = ["package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"];

// The macOS build copies the whole collector, even files npm would omit.
// Check its input as well as the public file list in package.json.
function runtimeFiles(directory, pkg) {
  const expected = new Set(pkg.files.filter(name => /^(bin|collector)\//.test(name)));
  for (const folder of ["bin", "collector"]) {
    const path = join(directory, folder);
    if (!lstatSync(path).isDirectory()) throw new Error(`Expected a directory at ${folder}`);
    for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const file = relative(directory, join(entry.parentPath, entry.name));
      if (!entry.isFile() || !expected.has(file)) {
        throw new Error(`Unexpected runtime file ${file}. Use a clean public checkout.`);
      }
    }
  }
  return [...expected];
}

// A private install can replace adapters in place without adding a file.
// Check the public CLI configuration on both sides of the settings contract
// without importing any provider, looking at a home folder or running a tool.
function publicDefaults(directory) {
  const read = file => readFileSync(join(directory, file), "utf8");
  const sources = JSON.parse(read("collector/desktop-sources.json"));
  const registry = read("collector/providers/index.mjs");
  for (const [id, key] of [["codex", "USAGE_HUB_CODEX_BIN"], ["grok", "USAGE_HUB_GROK_BIN"],
    ["antigravity", "USAGE_HUB_AGY_BIN"]]) {
    const source = sources.find(source => source.id === id);
    if (!source?.fields.some(field => field.kind === "executable" && field.key === key) ||
        !read(`collector/providers/${id}.mjs`).includes(key) || !registry.includes(`"${id}"`)) {
      throw new Error(`Missing the public ${id} CLI adapter. Check for local replacements.`);
    }
  }
  const swift = "apps/macos-menu-bar/Sources/UsageMenuBar/";
  for (const file of ["UsageMenuBarApp.swift", "WindowSidebar.swift"]) {
    if (!/"League\.feature\.enabled"\)[^\n]*= false/.test(read(swift + file))) {
      throw new Error(`BurnBoard must be opt-in in ${file}`);
    }
  }
}

function verifyApp(directory, version, runtime, brands) {
  const zip = join(directory, zipPath);
  validateAppZip(zip, "AI Usage Dashboard Menu Bar.app");
  const entries = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trimEnd().split("\n");
  const files = entries.filter(name => !name.endsWith("/"));
  if (new Set(files).size !== files.length) throw new Error(`Duplicate file in ${zipPath}`);
  const read = file => execFileSync("unzip", ["-p", zip, app + file], { maxBuffer: 8 * 1024 * 1024 });
  const packed = versionInPlist(read("Info.plist").toString());
  if (packed !== version) {
    throw new Error(`${zipPath} holds version ${packed}, expected ${version}. Run npm run prebuilt:menubar`);
  }
  const resources = [...notices, ...runtime.filter(name => name.startsWith("collector/")), ...brands];
  const widget = "PlugIns/QuotaWidget.appex/Contents/";
  const expected = new Set([
    "MacOS/UsageMenuBar", "Resources/AppIcon.icns", "Resources/en.lproj/InfoPlist.strings", "Info.plist",
    "_CodeSignature/CodeResources",
    widget + "MacOS/QuotaWidget", widget + "Info.plist", widget + "_CodeSignature/CodeResources",
    ...brands.map(file => widget + "Resources/" + file),
    ...resources.map(file => "Resources/" + file),
  ].map(name => app + name));
  for (const name of files) {
    if (!expected.has(name)) throw new Error(`Unexpected entry in ${zipPath}: ${name}`);
  }
  for (const name of expected) {
    if (!files.includes(name)) throw new Error(`Missing ${name} in ${zipPath}`);
  }
  for (const file of resources) {
    const source = file.startsWith("brands/") ? join(directory, "public", file) : join(directory, file);
    const copies = ["Resources/" + file, ...(brands.includes(file) ? [widget + "Resources/" + file] : [])];
    if (!copies.every(copy => read(copy).equals(readFileSync(source)))) {
      throw new Error(`Outdated ${file} in ${zipPath}. Run npm run prebuilt:menubar`);
    }
  }
}

export function verifyPackage(directory, { webOnly = false, allowIncomplete = false } = {}) {
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const runtime = runtimeFiles(directory, pkg);
  publicDefaults(directory);
  // Ask npm for the list it will actually pack, including its implicit files.
  // --ignore-scripts keeps this from re-entering prepack.
  const [pack] = JSON.parse(execFileSync("npm",
    ["pack", "--offline", "--dry-run", "--ignore-scripts", "--json"],
    { cwd: directory, encoding: "utf8" }));
  // npm can mask the build UUID as "***" even in --json output. Only
  // restore that exact directory for the two generated framework manifests.
  const masked = /^dist\/client\/_next\/static\/\*\*\*\/(_(?:build|ssg)Manifest\.js)$/;
  for (const file of pack.files) {
    const match = masked.exec(file.path);
    if (!match) continue;
    const path = "dist/client/_next/static";
    const ids = readdirSync(join(directory, path)).filter(id =>
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) &&
      existsSync(join(directory, path, id, match[1])));
    if (ids.length === 1) file.path = [path, ids[0], match[1]].join("/");
  }
  const packed = new Set(pack.files.map(file => file.path));
  const required = [...notices, "README.md", "README.zh-CN.md", ...runtime];
  const brands = readdirSync(join(directory, "public", "brands"))
    .filter(file => /^(?:[\w-]+\.(?:png|svg)|palette\.json)$/.test(file))
    .map(file => "brands/" + file);
  const web = [...pages, "dist/client/favicon.svg", "dist/client/og.png", ...brands.map(file => "dist/client/" + file)];
  const allowed = new Set([...required, ...web, zipPath]);
  const assets = /^dist\/client\/(?:_next\/static|assets)\/(?:[\w-]+\/)*[\w.-]+\.(?:css|js)$/;
  for (const file of packed) {
    if (!allowed.has(file) && !assets.test(file)) {
      throw new Error(`Unexpected npm package entry ${file}`);
    }
  }
  for (const file of required) {
    if (!packed.has(file)) throw new Error(`Missing required package file ${file}`);
  }

  const missing = web.filter(file => !packed.has(file));
  for (const ext of [".js", ".css"]) {
    if (!pack.files.some(file => assets.test(file.path) && file.path.endsWith(ext) && file.size)) {
      missing.push(`dist/client/*${ext}`);
    }
  }
  if (existsSync(join(directory, zipPath))) {
    if (!packed.has(zipPath)) throw new Error(`npm omitted ${zipPath}`);
    verifyApp(directory, pkg.version, runtime, brands);
  } else if (!webOnly) {
    missing.push(zipPath);
  }
  if (missing.length) {
    const reason = `Missing prebuilt files: ${missing.join(", ")}. Run npm run build and npm run prebuilt:menubar (macOS).`;
    if (!allowIncomplete) throw new Error(reason);
    console.warn(reason, "Allowing an incomplete local pack.");
  }
  return packed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const webOnly = process.argv.includes("--web");
  try {
    const files = verifyPackage(root, {
      webOnly,
      allowIncomplete: !webOnly && process.env.USAGE_HUB_ALLOW_INCOMPLETE_PACK === "1",
    });
    console.log(`Verified ${files.size} files in the npm package.`);
  } catch (error) {
    console.error(`Refusing to pack: ${error.message}`);
    process.exitCode = 1;
  }
}
