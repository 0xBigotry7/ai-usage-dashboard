// Renders the pictures in docs/images from the app's own demo mode, in English
// for README.md and in Simplified Chinese for README.zh-CN.md. Only the demo's
// synthetic view is drawn, never the desktop or live data. Run it again after
// a change to the interface.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";

if (process.platform !== "darwin") throw new Error("Preview rendering requires macOS");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const images = resolve(root, "docs/images");

const window = (page, appearance) => [
  "--demo-page", page, "--demo-appearance", appearance, "--demo-width", "1180", "--demo-export",
];
// menu-bar-overview.png keeps its old name: the npm page of versions already
// published links to it.
const pictures = [
  { file: "menu-bar-overview.png", args: window("overview", "dark") },
  { file: "overview-light.png", args: window("overview", "light") },
  { file: "source-detail.png", args: window("claude", "dark") },
  { file: "history.png", args: window("history", "dark") },
  { file: "notch-panel.png", args: ["--demo-appearance", "dark", "--demo-export-notch"] },
];
const languages = [
  { code: "en", folder: images },
  { code: "zh-Hans", folder: resolve(images, "zh-Hans") },
];

const build = ["build", "-c", "release", "--package-path", "apps/macos-menu-bar"];
execFileSync("swift", build, { cwd: root, stdio: "inherit" });
const bin = execFileSync("swift", [...build, "--show-bin-path"], { cwd: root, encoding: "utf8" }).trim();

// What the repository keeps of a picture. EXIF, text and the color profile go,
// for they can name the machine and its monitor; the colors the profile stood
// for become plain sRGB, the same on every screen. With a palette a picture for
// a Retina display is as small as one for an ordinary display.
const compact = (png) => sharp(png).png({ palette: true, quality: 100, effort: 10 }).toBuffer();

await Promise.all(languages.map(async ({ code, folder }) => {
  mkdirSync(folder, { recursive: true });
  for (const { file, args } of pictures) {
    const output = resolve(folder, file);
    // Run from the repository root, where the demo finds public/brands.
    // With a mouse attached a Mac draws scroll bars beside the content and
    // squeezes it; the pictures are the same everywhere without them.
    await promisify(execFile)(resolve(bin, "UsageMenuBar"), ["--demo", ...args, output, "-appLanguage", code,
      "-AppleShowScrollBars", "WhenScrolling"], { cwd: root, timeout: 30_000 });
    writeFileSync(output, await compact(readFileSync(output)));
    console.log(`Saved ${output.slice(root.length + 1)}`);
  }
}));
