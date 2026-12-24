// `npm run generate:cloud-secrets`: one secret for writing to the hosted
// dashboard, one code for reading it. With `-- --force` it replaces the pair
// that is there, which the deployed dashboard and every collector still hold.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const directory = join(homedir(), ".usage-hub");
const path = join(directory, "cloud-secrets.json");
const replacing = existsSync(path);
if (replacing && !process.argv.includes("--force")) {
  console.error(
    `${path} already holds the secrets of a deployment. New ones lock every ` +
      "collector out until the dashboard is deployed with them. To replace " +
      "them, run: npm run generate:cloud-secrets -- --force",
  );
  process.exit(1);
}
await mkdir(directory, { recursive: true, mode: 0o700 });
await writeFile(
  path,
  `${JSON.stringify({
    INGEST_TOKEN: randomBytes(32).toString("hex"),
    // Shorter, since a person may have to type it.
    VIEW_TOKEN: randomBytes(18).toString("base64url"),
  })}\n`,
  { encoding: "utf8", mode: 0o600 },
);
await chmod(path, 0o600);
console.log(`Cloud deployment secrets generated at ${path}.`);
if (replacing) {
  console.log(
    "Deploy the dashboard with them, then run npm run configure:cloud again " +
      "on every machine that pushes to it.",
  );
}
