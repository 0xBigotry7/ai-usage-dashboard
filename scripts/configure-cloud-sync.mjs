// `npm run configure:cloud -- https://dashboard.example`: points this machine's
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
import { resolveHomePath } from "../collector/shared.mjs";

const USAGE =
  "Usage: npm run configure:cloud -- https://your-dashboard.example\n" +
  "Run npm run generate:cloud-secrets first, or set " +
  "USAGE_HUB_PUSH_TOKEN and USAGE_HUB_VIEW_TOKEN.";

function fail(message) {
  console.error(message);
  process.exit(1);
}

const directory = join(homedir(), ".usage-hub");
const secretsPath = join(directory, "cloud-secrets.json");

// The dashboard's address, with or without the path of its ingest endpoint.
let endpoint;
try {
  endpoint = new URL(process.argv[2]?.trim());
} catch {
  fail(USAGE);
}
if (endpoint.pathname === "/") endpoint.pathname = "/api/ingest";
if (
  endpoint.protocol !== "https:" ||
  endpoint.username ||
  endpoint.password ||
  endpoint.pathname !== "/api/ingest" ||
  endpoint.search ||
  endpoint.hash
) {
  fail("Cloud sync URL must be a credential-free HTTPS address: the dashboard's own, or its /api/ingest endpoint.");
}

// Read the file the way the collector does, but into a copy: a token given on
// the command line still wins over a saved one.
const stored = { USAGE_HUB_ENV_FILE: process.env.USAGE_HUB_ENV_FILE };
await loadPrivateEnvironment(stored);
const rawViewCodePath =
  process.env.USAGE_HUB_VIEW_CODE_FILE?.trim() ||
  stored.USAGE_HUB_VIEW_CODE_FILE?.trim();
const viewCodePath = rawViewCodePath
  ? resolveHomePath(rawViewCodePath)
  : join(directory, "view-code");
let generatedSecrets;
try {
  generatedSecrets = JSON.parse((await readPrivateFile(secretsPath)) || "{}");
} catch {
  fail(`${secretsPath} is not valid JSON. Run npm run generate:cloud-secrets -- --force to make it again, then deploy again.`);
}

const pushToken =
  process.env.USAGE_HUB_PUSH_TOKEN?.trim() ||
  generatedSecrets.INGEST_TOKEN ||
  generatedSecrets.ingestToken ||
  stored.USAGE_HUB_PUSH_TOKEN;
const viewToken =
  process.env.USAGE_HUB_VIEW_TOKEN?.trim() ||
  generatedSecrets.VIEW_TOKEN ||
  generatedSecrets.viewToken ||
  (await readPrivateFile(viewCodePath)).trim();

// A secret that is not text was not made by generate:cloud-secrets.
if (![pushToken, viewToken].every((secret) => secret && typeof secret === "string")) {
  fail(USAGE);
}
if ([pushToken, viewToken].some((secret) => /[\p{Cc}\s]/u.test(secret))) {
  fail("Cloud sync tokens must not contain control characters or whitespace.");
}

const saved = await saveEnvValues(privateEnvPath(), {
  USAGE_HUB_PUSH_URL: endpoint.href,
  USAGE_HUB_PUSH_TOKEN: pushToken,
  USAGE_HUB_CLOUD_URL: `${endpoint.origin}/`,
});
if (!saved) process.exit(1);
try {
  await writePrivateFile(viewCodePath, `${viewToken}\n`);
} catch (error) {
  fail(`Could not save ${viewCodePath}: ${error.message}`);
}
console.log("Cloud sync secrets saved to the local private configuration.");
