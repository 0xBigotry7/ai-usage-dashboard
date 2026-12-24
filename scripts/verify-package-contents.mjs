/**
 * prepack guard: refuse to pack/publish a tarball that is missing the
 * prebuilt artifacts the published CLI depends on, or whose macOS app is of
 * another version.
 *
 * Escape hatch for local experiments on machines that cannot produce the
 * menu bar zip: USAGE_HUB_ALLOW_INCOMPLETE_PACK=1 npm pack
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { versionInPlist } from "../bin/menubar-install.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const required = [
  ["dist/client", "npm run build"],
  ["dist/server/prerendered-routes/index.html", "npm run build"],
  ["dist/server/prerendered-routes/display.html", "npm run build"],
  ["prebuilt/menubar.zip", "npm run prebuilt:menubar (macOS + Xcode)"],
];

const missing = required.filter(([relative]) => !existsSync(join(root, relative)));

if (missing.length > 0 && process.env.USAGE_HUB_ALLOW_INCOMPLETE_PACK !== "1") {
  console.error("Refusing to pack an incomplete package. Missing:");
  for (const [relative, remedy] of missing) {
    console.error(`  - ${relative}  (produce it with: ${remedy})`);
  }
  console.error(
    "Set USAGE_HUB_ALLOW_INCOMPLETE_PACK=1 to bypass for local experiments.",
  );
  process.exit(1);
}

// `ai-usage-hub menubar` installs the zip when the app it finds is older than
// the package. A zip of another version would be installed again on every run.
const zip = join(root, "prebuilt", "menubar.zip");
if (existsSync(zip)) {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const packed = versionInPlist(
    execFileSync("unzip", ["-p", zip, "*.app/Contents/Info.plist"], {
      encoding: "utf8",
    }),
  );
  if (packed !== version) {
    console.error(
      `Refusing to pack: prebuilt/menubar.zip holds the app at version ${packed}, ` +
        `and package.json says ${version}. Run: npm run prebuilt:menubar`,
    );
    process.exit(1);
  }
}

if (missing.length > 0) {
  console.warn(
    `Packing with ${missing.length} missing prebuilt artifact(s) because ` +
      "USAGE_HUB_ALLOW_INCOMPLETE_PACK=1 is set.",
  );
}
