import { tokScale } from "./league/tokscale.mjs";
import { serveLeague } from "./league/route.mjs";
import { accountCards, separates } from "./account-cards.mjs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { collectLocalProviders } from "./providers/index.mjs";
import { collectRemoteSnapshotProviders } from "./providers/remote-snapshot.mjs";
import { createHistoryStore, withBalanceSpend } from "./history.mjs";
import { branding, withGauges } from "./gauge.mjs";
import { readDesktopPreferences, sourceConfiguration, widgetSnapshot } from "./desktop-preferences.mjs";
import { serveMuseForm } from "./muse-form.mjs";
import { outboundSnapshot } from "./outbound-snapshot.mjs";
import { describeSources } from "./source-inventory.mjs";
import { loadPrivateEnvironment } from "./private-env.mjs";
import { HUB_VERSION, resolvePollIntervalMs } from "./shared.mjs";
import { watchForWakes } from "./sleep-watch.mjs";

const HOST = process.env.USAGE_HUB_HOST || "127.0.0.1";
const PORT = Number(process.env.USAGE_HUB_PORT || 4317);
const POLL_INTERVAL_MS = resolvePollIntervalMs(
  process.env.USAGE_HUB_POLL_INTERVAL_MS,
);
const STARTED_AT = new Date().toISOString();
// The dashboard's own page, on its usual port and on the one PORT moves it to:
// `ai-usage-hub` hands both processes the same environment.
const ALLOWED_BROWSER_ORIGINS = new Set([3000, Number(process.env.PORT) || 3000].flatMap((port) => [
  `http://localhost:${port}`,
  `http://127.0.0.1:${port}`,
]));

await loadPrivateEnvironment();

const history = createHistoryStore();
let latest = {
  generatedAt: null,
  collector: {
    host: hostname(),
    version: HUB_VERSION,
    state: "starting",
    startedAt: STARTED_AT,
  },
  providers: [],
};
let refreshPromise = null;
let refreshIsForced = false;

async function pushRemoteSnapshot(snapshot, { url, token }) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:") {
    throw new Error("Cloud sync URL must use HTTPS");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
      },
      body: JSON.stringify(outboundSnapshot(snapshot)),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Cloud sync returned HTTP ${response.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function refresh({ forceLocal = false } = {}) {
  if (refreshPromise) {
    if (!forceLocal || refreshIsForced) return refreshPromise;
    // Do not drop the force flag: run a forced refresh once the in-flight
    // periodic refresh settles, and hand its result back to the caller.
    return refreshPromise
      .catch(() => {})
      .then(() => refresh({ forceLocal: true }));
  }
  refreshIsForced = forceLocal;
  refreshPromise = (async () => {
    const push = await loadPrivateEnvironment();
    const desktop = await readDesktopPreferences();
    const localProviders = await collectLocalProviders(process.env, {
      force: forceLocal, desktop,
    });
    const remoteProviders = await collectRemoteSnapshotProviders(
      process.env,
      localProviders.filter(p => !separates(p.id, desktop)).map((provider) => provider.id),
    );
    const collected = accountCards(localProviders, remoteProviders.filter(p => sourceConfiguration(p.id, desktop, process.env).mode !== "off"), desktop);
    const generatedAt = new Date();
    try {
      history.save(collected, generatedAt);
    } catch (error) {
      console.warn(
        `Failed to write history: ${error?.message || "unknown error"}`,
      );
    }
    // After the save, so this cycle's reading is part of the spend it reports.
    const providers = withGauges(withBalanceSpend(collected, history, generatedAt));
    latest = {
      desktopShortcuts: { gemini: desktop.shortcuts.gemini === true, muse: desktop.shortcuts.muse === true },
      generatedAt: generatedAt.toISOString(),
      branding: branding(process.env),
      collector: {
        host: hostname(),
        version: HUB_VERSION,
        state: providers.some((provider) => provider.state === "ready")
          ? "online"
          : "attention",
        startedAt: STARTED_AT,
      },
      providers,
    };
    try {
      if (push) await pushRemoteSnapshot(latest, push);
    } catch (error) {
      console.warn(`Cloud sync failed: ${error?.message || "unknown error"}`);
    }
    return latest;
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_BROWSER_ORIGINS.has(origin)
      ? origin
      : "http://localhost:3000",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function sendJson(response, status, payload, origin = "") {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(origin),
  });
  response.end(JSON.stringify(payload));
}

// Stops DNS rebinding: a web page that points its own domain at 127.0.0.1 still
// sends that domain as Host.
function allowedHostHeader(host) {
  const port = server.address()?.port || PORT;
  const normalized = String(host || "").toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

const server = createServer(async (request, response) => {
  const origin = request.headers.origin || "";
  if (!allowedHostHeader(request.headers.host)) {
    sendJson(response, 403, { error: "host_not_allowed" }, origin);
    return;
  }
  if (request.method === "OPTIONS") {
    if (origin && !ALLOWED_BROWSER_ORIGINS.has(origin)) {
      sendJson(response, 403, { error: "origin_not_allowed" }, origin);
      return;
    }
    response.writeHead(204, corsHeaders(origin));
    response.end();
    return;
  }

  // Not every request target is a URL: "//" makes the parser throw, and a web
  // page can send it. Outside a try, that would end the process.
  let url;
  try {
    url = new URL(request.url || "/", `http://${request.headers.host}`);
  } catch {
    sendJson(response, 400, { error: "bad_request" }, origin);
    return;
  }
  try {
    if (url.pathname === "/league" || url.pathname.startsWith("/league/")) {
      await serveLeague(request, response, url);
      return;
    }
    if (url.pathname === "/muse" && (request.method === "GET" || request.method === "POST")) {
      const settings = sourceConfiguration("muse", await readDesktopPreferences(), process.env);
      const path = settings.mode === "off" ? null : settings.env.USAGE_HUB_MUSE_FILE?.trim();
      if (!path) {
        sendJson(response, 404, { error: "Muse manual entry is not configured" }, origin);
        return;
      }
      if (request.method === "POST" &&
          (origin !== url.origin || !request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded"))) {
        sendJson(response, 403, { error: "local_form_required" }, origin);
        return;
      }
      await serveMuseForm(request, response, path, url.searchParams.get("saved") === "1", async () => {
        // Let a running round finish first: joining it would return figures
        // read before this form was saved.
        await refreshPromise?.catch(() => {});
        await refresh({ forceLocal: true });
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/widget") {
      if (origin && !ALLOWED_BROWSER_ORIGINS.has(origin)) {
        sendJson(response, 403, {error: "origin_not_allowed"}, origin);
        return;
      }
      const {widgetEnabled, language, sources} = await readDesktopPreferences();
      const visible = latest.providers.filter(p => sources[p.id.replace(/--.*$/, "")]?.mode !== "off");
      sendJson(response, 200, widgetSnapshot({providers: visible}, widgetEnabled, Date.now(), language), origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/healthz") {
      sendJson(response, 200, {
        ok: true,
        version: HUB_VERSION,
        host: hostname(),
        generatedAt: latest.generatedAt,
      }, origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/usage") {
      if (!latest.generatedAt) {
        void refresh().catch((error) => {
          console.warn(
            `Initial refresh failed: ${error?.message || "unknown error"}`,
          );
        });
      }
      sendJson(response, 200, latest, origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/sources") {
      // For the desktop app only: it names local paths, so no web page,
      // the dashboard's included, gets to read it.
      if (origin) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      sendJson(response, 200, {
        version: HUB_VERSION,
        sources: await describeSources(await readDesktopPreferences(), process.env),
      }, origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/history") {
      sendJson(response, 200, {
        generatedAt: new Date().toISOString(),
        points: history.recent(url.searchParams.get("hours")),
      }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/refresh") {
      if (origin && !ALLOWED_BROWSER_ORIGINS.has(origin)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      sendJson(response, 200, await refresh({ forceLocal: true }), origin);
      return;
    }
    sendJson(response, 404, { error: "Not found" }, origin);
  } catch (error) {
    sendJson(response, 500, {
      error: "collector_error",
      message: error?.message || "Collector failed",
    }, origin);
  }
});

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Another collector may be running; ` +
        `stop it or set USAGE_HUB_PORT to a free port and retry.`,
    );
    process.exit(1);
  }
  throw error;
});
server.listen(PORT, HOST, () => {
  tokScale.start();
  console.log(`AI Usage Dashboard collector: http://${HOST}:${PORT}`);
  // `ai-usage-hub` shows its address only once this collector holds its port.
  // Asking the port would not tell it from another collector already there.
  process.send?.("listening");
});
void refresh().catch((error) => {
  console.warn(
    `Initial refresh failed; retrying next cycle: ${error?.message || "unknown error"}`,
  );
});

function refreshQuietly() {
  return refresh().catch((error) => {
    console.warn(
      `Periodic refresh failed: ${error?.message || "unknown error"}`,
    );
  });
}
const interval = setInterval(refreshQuietly, POLL_INTERVAL_MS);
interval.unref();

// After a wake, don't wait for the next tick. A round may still be under way
// from before the sleep, which probably cut it off; refresh() would only join
// it, so let it finish first. Sources that aren't due are not asked again.
const wakes = watchForWakes(async () => {
  await refreshPromise?.catch(() => {});
  await refreshQuietly();
});

function shutdown() {
  tokScale.stop();
  wakes.stop();
  clearInterval(interval);
  server.close(() => {
    history.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// The menu bar app passes its own pid. If the app is killed without the
// chance to stop this process, the collector is re-parented; stop then, so a
// later launch starts current code instead of adopting a stale collector.
const ownerPid = Number(process.env.USAGE_HUB_OWNER_PID);
if (Number.isInteger(ownerPid) && ownerPid > 1) {
  setInterval(() => {
    if (process.ppid !== ownerPid) shutdown();
  }, 5_000).unref();
}
