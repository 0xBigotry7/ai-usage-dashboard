// `npm run copy:view-code`: puts the hosted dashboard's code on the clipboard
// without printing it, where scrollback would keep it. macOS only (pbcopy).
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readPrivateFile } from "../bin/configure-lib.mjs";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";
import { resolveHomePath } from "../collector/shared.mjs";

const saved = { USAGE_HUB_ENV_FILE: process.env.USAGE_HUB_ENV_FILE };
await loadPrivateEnvironment(saved);
const rawPath =
  process.env.USAGE_HUB_VIEW_CODE_FILE?.trim() ||
  saved.USAGE_HUB_VIEW_CODE_FILE?.trim();
const path = rawPath
  ? resolveHomePath(rawPath)
  : join(homedir(), ".usage-hub", "view-code");

let code;
try {
  code = (await readPrivateFile(path)).trim();
} catch (error) {
  console.error(`Could not read ${path}: ${error.message}`);
  process.exit(1);
}
if (!code) {
  console.error("No view code on this machine yet. Run npm run configure:cloud first.");
  process.exit(1);
}
const result = spawnSync("pbcopy", [], {
  input: code,
  encoding: "utf8",
  stdio: ["pipe", "ignore", "inherit"],
});
if (result.error) {
  console.error(`Could not run pbcopy, which only macOS has. The code is in ${path}.`);
}
if (result.status !== 0) process.exit(result.status || 1);
console.log("View code copied to the clipboard.");
