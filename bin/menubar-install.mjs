/**
 * Unpacks the prebuilt macOS app for `ai-usage-hub menubar`. Apart from the
 * CLI so that a test can run it on a folder of its own.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/** The version in the text of an app's Info.plist, or null without one. */
export function versionInPlist(plist) {
  return (
    plist.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
    )?.[1] ?? null
  );
}

/** The version an app bundle says it is, or null when there is none to read. */
export function readAppVersion(appPath) {
  try {
    return versionInPlist(
      readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8"),
    );
  } catch {
    return null;
  }
}

/**
 * Puts the app from the zip at appPath, in place of one that is there. It is
 * unpacked beside that one and moved in only when it is whole, so a zip that
 * cannot be read, or a full disk, leaves the old app where it was. Throws then.
 */
export function installApp({ zipPath, appPath }) {
  const folder = path.dirname(appPath);
  mkdirSync(folder, { recursive: true });
  const unpacked = mkdtempSync(path.join(folder, ".ai-usage-hub-"));
  try {
    // ditto preserves the ad-hoc code signature; the zip contains the .app as
    // its single top-level entry.
    execFileSync("/usr/bin/ditto", ["-x", "-k", zipPath, unpacked], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    const newApp = path.join(unpacked, path.basename(appPath));
    if (!readAppVersion(newApp)) {
      throw new Error(`${zipPath} does not hold ${path.basename(appPath)}`);
    }
    rmSync(appPath, { recursive: true, force: true });
    renameSync(newApp, appPath);
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
}
