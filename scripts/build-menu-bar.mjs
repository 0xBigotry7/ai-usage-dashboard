import { execFileSync } from "node:child_process";
import {
  chmod,
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { widgetSources } from "./widget-sources.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packagePath = join(root, "apps", "macos-menu-bar");
const outputAppPath = join(
  root,
  "dist",
  "AI Usage Dashboard Menu Bar.app",
);
const stagingRoot = await mkdtemp(
  join(tmpdir(), "ai-usage-dashboard-menubar-"),
);
try {
const swiftScratchPath = join(stagingRoot, "swift-build");
const appPath = join(stagingRoot, "AI Usage Dashboard Menu Bar.app");
const contentsPath = join(appPath, "Contents");
const executablePath = join(contentsPath, "MacOS", "UsageMenuBar");
const brandsSourcePath = join(root, "public", "brands");
const brandsDestinationPath = join(contentsPath, "Resources", "brands");
const collectorDestinationPath = join(
  contentsPath,
  "Resources",
  "collector",
);
const packageJson = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
const version = String(packageJson.version);
const dashboardURL =
  process.env.USAGE_HUB_DASHBOARD_URL?.trim() ||
  "http://localhost:3000";
if (!/^\d+(?:\.\d+){0,2}$/.test(version)) {
  throw new Error(`package.json contains an invalid app version: ${version}`);
}
if (!/^https?:\/\/[^<>"\s]+$/.test(dashboardURL)) {
  throw new Error("USAGE_HUB_DASHBOARD_URL must be an HTTP(S) URL");
}
// Where the app looks for newer releases ("owner/name" on GitHub), and whether
// this is the release workflow's build. A build made anywhere else only ever
// reminds about updates; it never installs one by itself.
// GitHub Actions names the repository it runs in, so a fork's release follows
// the fork and not this project.
const updateRepository =
  process.env.USAGE_HUB_UPDATE_REPO?.trim() ||
  process.env.GITHUB_REPOSITORY ||
  "0xBigotry7/burnrings";
if (!/^[\w.-]+\/[\w.-]+$/.test(updateRepository)) {
  throw new Error("USAGE_HUB_UPDATE_REPO must look like owner/name");
}
//
// GITHUB_WORKFLOW is the workflow's display name. Renaming "Release" in
// .github/workflows/release.yml means renaming it here too, or released builds
// stop updating themselves.
const buildOrigin = process.env.GITHUB_WORKFLOW === "Release" ? "release" : "local";

execFileSync(
  "swift",
  [
    "build",
    "-c",
    "release",
    "--package-path",
    packagePath,
    "--scratch-path",
    swiftScratchPath,
  ],
  { cwd: root, stdio: "inherit" },
);

const binPath = execFileSync(
  "swift",
  [
    "build",
    "-c",
    "release",
    "--show-bin-path",
    "--package-path",
    packagePath,
    "--scratch-path",
    swiftScratchPath,
  ],
  { cwd: root, encoding: "utf8" },
).trim();

await rm(appPath, { recursive: true, force: true });
await mkdir(join(contentsPath, "MacOS"), { recursive: true });
await copyFile(join(binPath, "UsageMenuBar"), executablePath);
await chmod(executablePath, 0o755);

const brandFiles = (await readdir(brandsSourcePath))
  .filter((file) => /\.(svg|png)$/.test(file) || file === "palette.json")
  .sort();
if (brandFiles.length === 0) {
  throw new Error("No provider logos found in public/brands");
}
await mkdir(brandsDestinationPath, { recursive: true });
await Promise.all(
  brandFiles.map((file) =>
    copyFile(
      join(brandsSourcePath, file),
      join(brandsDestinationPath, file),
    ),
  ),
);
await cp(join(root, "collector"), collectorDestinationPath, {
  recursive: true,
});
await copyFile(
  join(root, "package.json"),
  join(contentsPath, "Resources", "package.json"),
);
// The licence and the notices of what is bundled travel with the app.
for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  await copyFile(join(root, notice), join(contentsPath, "Resources", notice));
}

// The app draws its own icon (AppIcon.swift). Pack it so Finder, Stage
// Manager, Mission Control, Spotlight and notifications show it, not only the
// Dock.
const iconSetPath = join(stagingRoot, "AppIcon.iconset");
execFileSync(join(binPath, "UsageMenuBar"), ["--export-icon", iconSetPath], {
  stdio: "inherit",
});
execFileSync(
  "iconutil",
  ["-c", "icns", iconSetPath, "-o", join(contentsPath, "Resources", "AppIcon.icns")],
  { stdio: "inherit" },
);

// Finder and Spotlight show a file's own name unless the app has a localized
// one, and trust that only while CFBundleDisplayName below matches the file.
// English alone is enough: every other system language falls back to it, and
// more .lproj folders would change the language of the system's own controls.
await mkdir(join(contentsPath, "Resources", "en.lproj"), { recursive: true });
await writeFile(
  join(contentsPath, "Resources", "en.lproj", "InfoPlist.strings"),
  'CFBundleDisplayName = "BurnRings";\n',
  "utf8",
);

await writeFile(
  join(contentsPath, "Info.plist"),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>AI Usage Dashboard Menu Bar</string>
  <key>LSHasLocalizedDisplayName</key>
  <true/>
  <key>CFBundleExecutable</key>
  <string>UsageMenuBar</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.aiusage.dashboard.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>Quota pool</string><key>CFBundleURLSchemes</key><array><string>burnrings</string><string>aiusage-dashboard</string></array></dict></array>
  <key>CFBundleName</key>
  <string>BurnRings</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSUserNotificationAlertStyle</key>
  <string>alert</string>
  <key>UsageHubUpdateRepository</key>
  <string>${updateRepository}</string>
  <key>UsageHubBuildOrigin</key>
  <string>${buildOrigin}</string>
  <key>UsageHubDashboardURL</key>
  <string>${dashboardURL
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")}</string>
</dict>
</plist>
`,
  "utf8",
);

// Produce a native WidgetKit extension without changing the npm/SwiftPM host layout.
const widgetSource = join(root, "apps", "macos-widget");
const widget = join(contentsPath, "PlugIns", "QuotaWidget.appex");
const widgetContents = join(widget, "Contents");
await mkdir(join(widgetContents, "MacOS"), { recursive: true });
// The sandbox keeps the widget out of the app's resources, so it has the
// providers' marks and colours in its own.
await cp(brandsDestinationPath, join(widgetContents, "Resources", "brands"), { recursive: true });
const arch = execFileSync("/usr/bin/uname", ["-m"], { encoding: "utf8" }).trim();
execFileSync("xcrun", ["swiftc", "-target", arch + "-apple-macos14.0", "-O",
  "-application-extension", "-parse-as-library", "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain", ...widgetSources(root),
  "-o", join(widgetContents, "MacOS", "QuotaWidget")], { stdio: "inherit" });
const widgetInfo = await readFile(join(widgetSource, "Info.plist"), "utf8");
await writeFile(join(widgetContents, "Info.plist"), widgetInfo.replaceAll("APP_VERSION", version));
const signingIdentity = process.env.USAGE_HUB_SIGN_IDENTITY || "-";
execFileSync("codesign", ["--force", "--sign", signingIdentity, "--entitlements",
  join(widgetSource, "widget.entitlements"), widget], { stdio: "inherit" });
execFileSync("xattr", ["-cr", appPath], {
  cwd: root,
  stdio: "inherit",
});
// The widget is signed first, on its own, and the app without --deep: that flag
// would sign the widget again and drop its entitlements.
execFileSync(
  "codesign",
  ["--force", "--sign", signingIdentity, appPath],
  { cwd: root, stdio: "inherit" },
);
execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], {
  cwd: root,
  stdio: "inherit",
});

await rm(outputAppPath, { recursive: true, force: true });
await mkdir(dirname(outputAppPath), { recursive: true });
execFileSync("ditto", [appPath, outputAppPath], {
  cwd: root,
  stdio: "inherit",
});
console.log(
  `Built ${outputAppPath} (${version}, ${brandFiles.length} provider logos)`,
);
} finally {
  await rm(stagingRoot, { recursive: true, force: true });
}
