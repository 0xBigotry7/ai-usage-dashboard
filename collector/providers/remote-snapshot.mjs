import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLOUD_TIMEOUT_MS } from "../cloud-channel.mjs";

// Reads back what other machines pushed to the hosted dashboard, so this one can
// show it next to its own sources. It signs in as a viewer, with the same code a
// person would type, and never sees a provider credential.

// Kept between cycles: signing in every minute would be wasteful, and the last
// good answer bridges an outage. Both belong to the dashboard they came from:
// when USAGE_HUB_CLOUD_URL changes, the session is not sent to the new address
// and the old dashboard's cards do not stand in for the new one's.
let sessionOrigin = null;
let sessionCookie = null;
let lastProviders = [];

// One limit for the whole exchange. A timer cleared as soon as the headers are
// in would leave a stalled body holding up every other source's refresh.
function timedFetch(url, options) {
  return fetch(url, {
    ...options,
    cache: "no-store",
    signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
  });
}

function safeOrigin(value) {
  if (!value) throw new Error("USAGE_HUB_CLOUD_URL is not configured");
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/"
  ) {
    throw new Error(
      "Remote snapshot URL must be a credential-free HTTPS origin",
    );
  }
  return url.origin;
}

async function login(origin, viewCodePath) {
  const code = (await readFile(viewCodePath, "utf8")).trim();
  if (!code) throw new Error("No dashboard view code found on this machine");
  const response = await timedFetch(`${origin}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!response.ok) {
    throw new Error(
      `Cloud view-code verification returned HTTP ${response.status}`,
    );
  }
  // getSetCookie keeps multiple Set-Cookie headers separate; the joined
  // "set-cookie" string cannot be split safely (cookie attributes contain
  // commas), so only fall back to it when getSetCookie is unavailable.
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  const setCookie =
    setCookies.find((value) => value?.trim()) ??
    response.headers.get("set-cookie");
  const cookie = setCookie?.split(";", 1)[0]?.trim();
  if (!cookie) throw new Error("Cloud did not return a viewer session");
  sessionCookie = cookie;
}

async function fetchSnapshot(origin, viewCodePath) {
  if (!sessionCookie) await login(origin, viewCodePath);
  let response = await timedFetch(`${origin}/api/usage`, {
    headers: { Cookie: sessionCookie },
  });
  if (response.status === 401) {
    sessionCookie = null;
    await login(origin, viewCodePath);
    response = await timedFetch(`${origin}/api/usage`, {
      headers: { Cookie: sessionCookie },
    });
  }
  if (!response.ok) {
    throw new Error(`Cloud snapshot returned HTTP ${response.status}`);
  }
  return response.json();
}

// Field by field, so nothing unexpected from the network lands in the snapshot.
// `remote_snapshot` is what keeps these from being pushed out again.
function cloneRemoteProvider(provider) {
  return {
    id: provider.id,
    name: provider.name || provider.id,
    shortName:
      provider.shortName || String(provider.id || "").slice(0, 2).toUpperCase(),
    accent: provider.accent || "#7bf1a8",
    state: provider.state,
    plan: provider.plan ?? null,
    source: `${provider.source || provider.name || provider.id} · sanitized snapshot`,
    sourceKind: "remote_snapshot",
    updatedAt: provider.updatedAt,
    ...(provider.billing === "prepaid" ? { billing: "prepaid" } : {}),
    windows: Array.isArray(provider.windows) ? provider.windows : [],
    balance: provider.balance ?? null,
    ...(provider.billing === "prepaid" ? { spend: provider.spend ?? null } : {}),
    usageDetails: Array.isArray(provider.usageDetails) ? provider.usageDetails : [],
    ...(Array.isArray(provider.readings) ? { readings: provider.readings } : {}),
    message: provider.message ?? null,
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
    if (origin !== sessionOrigin) {
      sessionOrigin = origin;
      sessionCookie = null;
      lastProviders = [];
    }
    const viewCodePath =
      env.USAGE_HUB_VIEW_CODE_FILE ||
      join(homedir(), ".usage-hub", "view-code");
    const snapshot = await fetchSnapshot(origin, viewCodePath);
    const providers = (Array.isArray(snapshot?.providers)
      ? snapshot.providers
      : []
    )
      .filter((provider) => provider && typeof provider.id === "string")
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
