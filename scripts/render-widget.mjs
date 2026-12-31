#!/usr/bin/env node
// Draws the desktop widget in every size, state and look to PNG files, with
// made-up readings. Needs a Mac with Swift; nothing is installed or read.
//
//   node scripts/render-widget.mjs <folder> [language]
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { widgetSources } from "./widget-sources.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [folder = "widget-shots", language = "en"] = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "burnrings-widget-"));
try {
  const tool = join(work, "render");
  execFileSync("xcrun", ["swiftc", "-swift-version", "6", ...widgetSources(root).filter((file) => !file.endsWith("UsageWidget.swift")),
    join(root, "apps/macos-widget/preview/main.swift"), "-o", tool], { stdio: "inherit" });
  // The marks and colours are found from the repository.
  execFileSync(tool, [resolve(folder), "-appLanguage", language], { cwd: root, stdio: "inherit" });
  console.log(`Drew the widget to ${resolve(folder)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
