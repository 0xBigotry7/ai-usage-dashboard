// `npm run generate:cloud-secrets`: one secret for writing to the hosted
// dashboard, one code for reading it. With `-- --force` it replaces the pair
// that is there, which the deployed dashboard and every collector still hold.
import { randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writePrivateFile } from "../bin/configure-lib.mjs";

const directory = join(homedir(), ".usage-hub");
const path = join(directory, "cloud-secrets.json");
let replacing = false;
try {
  await lstat(path);
  replacing = true;
} catch (error) {
  if (error?.code !== "ENOENT") {
    console.error(`Could not inspect ${path}: ${error.message}`);
    process.exit(1);
  }
}
if (replacing && !process.argv.includes("--force")) {
  console.error(
    `${path} already holds the secrets of a deployment. New ones lock every ` +
      "collector out until the dashboard is deployed with them. To replace " +
      "them, run: npm run generate:cloud-secrets -- --force",
  );
  process.exit(1);
}
try {
  await writePrivateFile(
    path,
    `${JSON.stringify({
      INGEST_TOKEN: randomBytes(32).toString("hex"),
      // Shorter, since a person may have to type it.
      VIEW_TOKEN: randomBytes(18).toString("base64url"),
    })}\n`,
  );
} catch (error) {
  console.error(`Could not save ${path}: ${error.message}`);
  process.exit(1);
}
console.log(`Cloud deployment secrets generated at ${path}.`);
if (replacing) {
  console.log(
    "Deploy the dashboard with them, then run npm run configure:cloud again " +
      "on every machine that pushes to it.",
  );
}
