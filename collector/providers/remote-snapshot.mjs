import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { cloudChannel, CLOUD_TIMEOUT_MS, redactCloudError, ViewerHttpError } from "../cloud-channel.mjs";
import { networkPolicy } from "../network-policy.mjs";
import { isSafeHeaderValue, readBoundedText } from "../provider-refresh.mjs";

// Reads back what other machines pushed to the hosted dashboard, so this one can
// show it next to its own sources. It signs in as a viewer, with the same code a
// person would type, and never sees a provider credential.

const MAX_VIEW_CODE_BYTES = 4_096;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

// One limit for the whole exchange. A timer cleared as soon as the headers are
// in would leave a stalled body holding up every other source's refresh.
// Redirects are never followed so view codes and session cookies cannot leak.
function timedFetch(url, options, signal) {
  signal.throwIfAborted();
  if (!networkPolicy().cloud) throw new Error("offline");
  return fetch(url, {
    ...options,
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(CLOUD_TIMEOUT_MS)]),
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
    if (error?.code) throw new Error("Dashboard view code file could not be read");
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

async function login(origin, code, signal) {
  const response = await timedFetch(`${origin}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  }, signal);
  await response.body?.cancel?.().catch(() => {});
  if (!response.ok) throw new ViewerHttpError(response, "login");
  const cookie = extractSessionCookie(response.headers);
  if (!cookie) throw new Error("Cloud did not return a viewer session");
  return cookie;
}

async function fetchSnapshot(session, origin, code) {
  const { signal } = session.controller;
  const read = () => timedFetch(`${origin}/api/usage`, {
    headers: { Cookie: session.cookie },
  }, signal);
  session.cookie ??= await login(origin, code, signal);
  let response = await read();
  // Only an explicit session expiry can trigger one viewer login. A 403
  // must never invalidate a provider login or start a sign-in loop.
  if (response.status === 401 && response.headers.get("cf-mitigated") !== "challenge") {
    await response.body?.cancel?.().catch(() => {});
    session.cookie = null;
    if (response.headers.has("retry-after")) throw new ViewerHttpError(response, "read");
    session.cookie = await login(origin, code, signal);
    response = await read();
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    if (response.status === 401) session.cookie = null;
    throw new ViewerHttpError(response, "read");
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

// The viewer session, its readings and its retry clock must change together.
// Check even while backing off: the code can be replaced at the same path.
async function viewerConfig(env) {
  if (!networkPolicy().cloud || !env.USAGE_HUB_CLOUD_URL?.trim()) return null;
  try {
    const origin = safeOrigin(env.USAGE_HUB_CLOUD_URL.trim());
    const path = env.USAGE_HUB_VIEW_CODE_FILE?.trim() ||
      join(homedir(), ".usage-hub", "view-code");
    const code = await readViewCode(path);
    const digest = createHash("sha256").update(code).digest("hex");
    return { origin, code, key: `${origin}\0${path}\0${digest}` };
  } catch (error) {
    return { key: null, error };
  }
}

async function readProviders(session, config) {
  try {
    if (config.error) throw config.error;
    const snapshot = await fetchSnapshot(session, config.origin, config.code);
    const providers = snapshot.providers
      .filter(
        (provider) =>
          provider &&
          typeof provider.id === "string" &&
          provider.id.trim() !== "" &&
          !FORBIDDEN_IDS.has(provider.id.trim()),
      )
      .map(cloneRemoteProvider);
    return { providers, error: null };
  } catch (error) {
    const detail = redactCloudError(error);
    const providers = session.lastGood.map((provider) => ({
      ...provider,
      source: `${provider.source} · last good data`,
      message: `Remote snapshot temporarily unavailable; showing last good data.${detail ? ` ${detail}` : ""}`,
    }));
    return { providers, error };
  }
}

export function createRemoteSnapshotReader({ onChange, ...options } = {}) {
  let current;
  let revision = 0;
  function clear() {
    revision += 1;
    current?.controller.abort();
    current = null;
  }
  function start(key) {
    const session = {
      key, controller: new AbortController(), lastGood: [],
      result: { providers: [], error: null },
    };
    session.channel = cloudChannel("Reading the hosted dashboard", async (env, config) => {
      const result = await readProviders(session, config);
      if (session !== current) return;
      // The file may have changed during a slow request, before the next poll.
      const latest = await viewerConfig(env);
      if (session !== current) return;
      if (!latest || latest.key !== session.key || !networkPolicy().cloud) {
        clear();
        return;
      }
      session.result = result;
      if (result.error) throw result.error;
      session.lastGood = result.providers;
    }, { ...options, viewer: true });
    return session;
  }

  async function read(session, env, config, force) {
    const attempted = await session.channel.run({ force }, env, config);
    if (attempted && (!current || session === current)) {
      await onChange?.(current?.result.providers ?? []);
    }
    if (session === current) return session.result;
  }

  return {
    clear,
    get providers() { return current?.result.providers ?? []; },
    get initializing() { return Boolean(current?.channel.running && !current.channel.status.okAt && !current.channel.status.error); },
    get status() { return current?.channel.status ?? { okAt: null, error: null }; },
    async run(env = process.env, { force = false, background = false } = {}) {
      const check = ++revision;
      const config = await viewerConfig(env);
      if (check !== revision) return;
      if (!config || !networkPolicy().cloud) {
        clear();
        return;
      }
      if (config.key !== current?.key) {
        clear();
        current = start(config.key);
      }
      // Complete the local identity check before publishing a round. Never
      // make the local adapters wait for the network.
      const work = read(current, env, config, force);
      if (!background) return work;
      void work.catch(() => console.warn("Could not publish hosted snapshot"));
    },
  };
}
