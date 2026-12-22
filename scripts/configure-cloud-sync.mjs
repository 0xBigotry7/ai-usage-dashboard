// `npm run configure:cloud -- https://…/api/ingest`: points this machine's
// collector at a hosted dashboard. The secrets come from generate:cloud-secrets,
// or from the environment on a second machine.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  privateEnvPath,
  readPrivateFile,
  saveEnvValues,
  writePrivateFile,
} from "../bin/configure-lib.mjs";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";

const pushUrl = process.argv[2]?.trim();
const directory = join(homedir(), ".usage-hub");

// Read the file the way the collector does, but into a copy: a token given on
// the command line still wins over a saved one.
const saved = { USAGE_HUB_ENV_FILE: process.env.USAGE_HUB_ENV_FILE };
await loadPrivateEnvironment(saved);
const viewCodePath =
  process.env.USAGE_HUB_VIEW_CODE_FILE?.trim() ||
  saved.USAGE_HUB_VIEW_CODE_FILE?.trim() ||
  join(directory, "view-code");
const generatedSecrets = JSON.parse(
  (await readPrivateFile(join(directory, "cloud-secrets.json"))) || "{}",
);

const pushToken =
  process.env.USAGE_HUB_PUSH_TOKEN?.trim() ||
  generatedSecrets.INGEST_TOKEN ||
  generatedSecrets.ingestToken ||
  saved.USAGE_HUB_PUSH_TOKEN;
const viewToken =
  process.env.USAGE_HUB_VIEW_TOKEN?.trim() ||
  generatedSecrets.VIEW_TOKEN ||
  generatedSecrets.viewToken ||
  (await readPrivateFile(viewCodePath)).trim();

if (!pushUrl || !pushToken || !viewToken) {
  console.error(
    "Usage: npm run configure:cloud -- https://your-dashboard.example/api/ingest\n" +
      "Run npm run generate:cloud-secrets first, or set " +
      "USAGE_HUB_PUSH_TOKEN and USAGE_HUB_VIEW_TOKEN.",
  );
  process.exit(1);
}

const endpoint = new URL(pushUrl);
if (
  endpoint.protocol !== "https:" ||
  endpoint.username ||
  endpoint.password ||
  endpoint.pathname !== "/api/ingest" ||
  endpoint.search ||
  endpoint.hash
) {
  console.error(
    "Cloud sync URL must be a credential-free HTTPS /api/ingest endpoint.",
  );
  process.exit(1);
}

await saveEnvValues(privateEnvPath(), {
  USAGE_HUB_PUSH_URL: pushUrl,
  USAGE_HUB_PUSH_TOKEN: pushToken,
  USAGE_HUB_CLOUD_URL: `${endpoint.origin}/`,
});
await writePrivateFile(viewCodePath, `${viewToken}\n`);
console.log("Cloud sync secrets saved to the local private configuration.");
