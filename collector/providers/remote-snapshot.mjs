import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLOUD_TIMEOUT_MS } from "../cloud-channel.mjs";
import { isSafeHeaderValue, readBoundedText } from "../provider-refresh.mjs";

// Reads back what other machines pushed to the hosted dashboard, so this one can
// show it next to its own sources. It signs in as a viewer, with the same code a
// person would type, and never sees a provider credential.

// Kept between cycles: signing in every minute would be wasteful, and the last
// good answer bridges an outage. Both belong to the dashboard they came from:
// when USAGE_HUB_CLOUD_URL changes, the session is not sent to the new address
// and the old dashboard's cards do not stand in for the new one's.
let sessionKey = null;
let sessionCookie = null;
let lastProviders = [];

const MAX_VIEW_CODE_BYTES = 4_096;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

// One limit for the whole exchange. A timer cleared as soon as the headers are
// in would leave a stalled body holding up every other source's refresh.
// Redirects are never followed so view codes and session cookies cannot leak.
import { networkPolicy } from "../network-policy.mjs";
function timedFetch(url, options) {
  if (!networkPolicy().cloud) throw new Error("offline");
  return fetch(url, {
    ...options,
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
  });
}

function safeOrigin(value) {
  if (!value) throw new Error("USAGE_HUB_CLOUD_URL is not configured");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Remote snapshot URL must be a credential-free HTTPS origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Remote snapshot URL must be a credential-free HTTPS origin",
    );
  }
  return url.origin;
}

async function readViewCode(viewCodePath) {
  try {
    const info = await stat(viewCodePath);
    if (!info.isFile() || info.size > MAX_VIEW_CODE_BYTES) {
      throw new Error("Dashboard view code file is invalid or too large");
    }
    const code = (await readFile(viewCodePath, "utf8")).trim();
    if (!code) throw new Error("No dashboard view code found on this machine");
    return code;
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("No dashboard view code found on this machine");
    }
    if (error?.code === "EACCES" || error?.code === "EPERM" || error?.code === "EISDIR") {
      throw new Error("Dashboard view code file could not be read");
    }
    throw error;
  }
}

function extractSessionCookie(headers) {
  // getSetCookie keeps multiple Set-Cookie headers separate; the joined
  // "set-cookie" string cannot be split safely (cookie attributes contain
  // commas), so only fall back to it when getSetCookie is unavailable.
  const rawList =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie().filter((value) => value?.trim())
      : [];
  const entries = rawList.length
    ? rawList
    : headers.get("set-cookie")
      ? [headers.get("set-cookie")]
      : [];
  const pairs = [];
  for (const entry of entries) {
    const pair = entry?.split(";", 1)[0]?.trim();
    if (pair && pair.includes("=") && isSafeHeaderValue(pair)) {
      pairs.push(pair);
    }
  }
  return pairs.length ? pairs.join("; ") : null;
}

async function login(origin, viewCodePath) {
  const code = await readViewCode(viewCodePath);
  const response = await timedFetch(`${origin}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  await response.body?.cancel?.().catch(() => {});
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Cloud view-code verification returned HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(
      `Cloud view-code verification returned HTTP ${response.status}`,
    );
  }
  const cookie = extractSessionCookie(response.headers);
  if (!cookie) throw new Error("Cloud did not return a viewer session");
  sessionCookie = cookie;
}

async function fetchSnapshot(origin, viewCodePath) {
  if (!sessionCookie) await login(origin, viewCodePath);
  let response = await timedFetch(`${origin}/api/usage`, {
    headers: { Cookie: sessionCookie },
  });
  if (response.status === 401) {
    await response.body?.cancel?.().catch(() => {});
    sessionCookie = null;
    await login(origin, viewCodePath);
    response = await timedFetch(`${origin}/api/usage`, {
      headers: { Cookie: sessionCookie },
    });
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Cloud snapshot returned HTTP ${response.status}`);
  }
  const text = await readBoundedText(response, MAX_SNAPSHOT_BYTES);
  let snapshot;
  try {
    snapshot = text !== null ? JSON.parse(text) : await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("Cloud snapshot returned data that could not be parsed");
    }
    throw error;
  }
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.providers)) {
    throw new Error("Cloud snapshot returned an unexpected answer");
  }
  return snapshot;
}

// Field by field, so nothing unexpected from the network lands in the snapshot.
// `remote_snapshot` is what keeps these from being pushed out again.
function cloneRemoteProvider(provider) {
  const id = provider.id.trim().slice(0, 64);
  const name = typeof provider.name === "string" && provider.name.trim() ? provider.name.trim().slice(0, 80) : id;
  return {
    id,
    name,
    shortName:
      (typeof provider.shortName === "string" && provider.shortName.trim().slice(0, 8)) ||
      id.slice(0, 2).toUpperCase(),
    accent: typeof provider.accent === "string" ? provider.accent.slice(0, 24) : "#7bf1a8",
    state: typeof provider.state === "string" ? provider.state : "error",
    plan: typeof provider.plan === "string" ? provider.plan.slice(0, 80) : null,
    source: `${(typeof provider.source === "string" && provider.source.trim()) || name} · sanitized snapshot`,
    sourceKind: "remote_snapshot",
    updatedAt: typeof provider.updatedAt === "string" ? provider.updatedAt : null,
    ...(provider.billing === "prepaid" ? { billing: "prepaid" } : {}),
    windows: Array.isArray(provider.windows) ? provider.windows : [],
    balance: provider.balance ?? null,
    ...(provider.billing === "prepaid" ? { spend: provider.spend ?? null } : {}),
    usageDetails: Array.isArray(provider.usageDetails) ? provider.usageDetails : [],
    ...(Array.isArray(provider.readings) ? { readings: provider.readings } : {}),
    message: typeof provider.message === "string" ? provider.message : null,
    tokenUsage: provider.tokenUsage ?? null,
    tokenEstimates: Array.isArray(provider.tokenEstimates)
      ? provider.tokenEstimates
      : provider.tokenUsage
        ? [provider.tokenUsage]
        : [],
  };
}

// The cards to show and, when the hosted dashboard could not be read, why.
// The caller tells that failure apart from a dashboard with no other machine.
export async function collectRemoteSnapshotProviders(env = process.env) {
  if (!env.USAGE_HUB_CLOUD_URL?.trim()) return { providers: [], error: null };
  try {
    const origin = safeOrigin(env.USAGE_HUB_CLOUD_URL.trim());
    const viewCodePath =
      env.USAGE_HUB_VIEW_CODE_FILE?.trim() ||
      join(homedir(), ".usage-hub", "view-code");
    const nextKey = `${origin}\0${viewCodePath}`;
    if (nextKey !== sessionKey) {
      sessionKey = nextKey;
      sessionCookie = null;
      lastProviders = [];
    }
    const snapshot = await fetchSnapshot(origin, viewCodePath);
    const providers = snapshot.providers
      .filter(
        (provider) =>
          provider &&
          typeof provider.id === "string" &&
          provider.id.trim() !== "" &&
          !FORBIDDEN_IDS.has(provider.id.trim()),
      )
      .map(cloneRemoteProvider);
    lastProviders = providers;
    return { providers, error: null };
  } catch (error) {
    return {
      providers: lastProviders.map((provider) => ({
        ...provider,
        source: `${provider.source} · last good data`,
        message: `Remote snapshot temporarily unavailable; showing last good data.${
          error?.message ? ` ${error.message}` : ""
        }`,
      })),
      error,
    };
  }
}
