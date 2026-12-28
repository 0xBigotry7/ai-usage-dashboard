import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const offline = Object.freeze({ feeds: false, vendors: false, cloud: false });
const standalone = Object.freeze({ feeds: true, vendors: true, cloud: true });

export function policyFile(env = process.env) {
  return join(env.HOME || homedir(), ".usage-hub", "network-policy.json");
}

// A separate, atomically replaced document: changing consent must never
// deserialize and rewrite the user's connections, private keys or overrides.
// Recheck before dispatch, including already queued work and open WebViews.
export function createPolicyReader(env = process.env) {
  const path = policyFile(env);
  let managed = env.USAGE_HUB_DESKTOP === "1";
  return () => {
    try {
      const info = statSync(path);
      managed = true;
      if (!info.isFile() || info.size > 4096) return offline;
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (data?.version !== 1 || !["localAndFeeds", "cloudSync"].includes(data.mode)) return offline;
      return { feeds: true, cloud: data.mode === "cloudSync", vendors: data.vendors === true };
    } catch (error) {
      // Keep explicit settings on CLI-only installations. A missing file
      // after a managed launch never silently restores network permissions.
      return !managed && error.code === "ENOENT" ? standalone : offline;
    }
  };
}

export const networkPolicy = createPolicyReader();
