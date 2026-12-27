import { localResetEvents } from "./reset-events.mjs";
import { withBillingCycles } from "./billing-cycle.mjs";
import { tokScale } from "./league/tokscale.mjs";
import { scan, serveLeague } from "./league/route.mjs";
import { scheduleLeagueHistoryCheckpoint } from "./league/history.mjs";
import { accountCards } from "./account-cards.mjs";
import { splitAccountId } from "./accounts.mjs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { hostname } from "node:os";
import { collectLocalProviders, shownLocalProviders } from "./providers/index.mjs";
import { collectRemoteSnapshotProviders } from "./providers/remote-snapshot.mjs";
import { createHistoryStore, withBalanceSpend } from "./history.mjs";
import { branding, withGauges } from "./gauge.mjs";
import { cloudChannel, CLOUD_TIMEOUT_MS } from "./cloud-channel.mjs";
import { createCloudSyncClient, handleCloudSyncRequest } from "./cloud-sync.mjs";
import {
  handleOutboundInspectorRequest,
  recordOutboundUpload,
  wrapCloudSyncFetch,
} from "./outbound-inspector.mjs";
import { readDesktopPreferences, sourceConfiguration, widgetSnapshot } from "./desktop-preferences.mjs";
import { serveMuseForm } from "./muse-form.mjs";
import { outboundSnapshot, withoutLocalDetails } from "./outbound-snapshot.mjs";
import { describeSources } from "./source-inventory.mjs";
import { loadPrivateEnvironment } from "./private-env.mjs";
import { HUB_VERSION, resolvePollIntervalMs } from "./shared.mjs";
import { watchForWakes } from "./sleep-watch.mjs";

// Prevent broken stdio pipes (e.g. parent CLI exiting first) from throwing
// an uncaught EPIPE before shutdown() can checkpoint SQLite WAL cleanly.
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.("error", (error) => {
    if (error?.code === "EPIPE" || error?.code === "ERR_STREAM_DESTROYED") return;
    throw error;
  });
}

const HOST = process.env.USAGE_HUB_HOST?.trim() || "127.0.0.1";
const rawPort = process.env.USAGE_HUB_PORT?.trim() || "";
const PORT = rawPort === "" ? 4317 : /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535) {
  console.error(`USAGE_HUB_PORT must be a port number from 1 to 65535, not "${process.env.USAGE_HUB_PORT}".`);
  process.exit(1);
}
const POLL_INTERVAL_MS = resolvePollIntervalMs(
  process.env.USAGE_HUB_POLL_INTERVAL_MS,
);
const STARTED_AT = new Date().toISOString();
// The dashboard's own page, on its usual port and on the one PORT moves it to:
// `ai-usage-hub` hands both processes the same environment.
const rawDashboardPort = process.env.PORT?.trim() || "";
const configuredDashboardPort = /^\d+$/.test(rawDashboardPort) ? Number(rawDashboardPort) : NaN;
const dashboardPorts = Number.isInteger(configuredDashboardPort) &&
    configuredDashboardPort >= 1 && configuredDashboardPort <= 65_535
  ? [3000, configuredDashboardPort]
  : [3000];
const ALLOWED_BROWSER_ORIGINS = new Set(dashboardPorts.flatMap((port) => [
  `http://localhost:${port}`,
  `http://127.0.0.1:${port}`,
  `http://[::1]:${port}`,
]));

await loadPrivateEnvironment();

// Opened once the collector holds its port, so a second launch on an occupied
// port never touches or contends on ~/.usage-hub/usage.db.
let history = null;
let leagueCheckpoint = null;
const cloudSync = createCloudSyncClient({
  env: process.env,
  fetchImpl: wrapCloudSyncFetch(),
});
let latest = {
  generatedAt: null,
  collector: {
    host: hostname(),
    version: HUB_VERSION,
    state: "starting",
    startedAt: STARTED_AT,
    pollIntervalMs: POLL_INTERVAL_MS,
  },
  providers: [],
};
// What the newest round read from the settings, and what the hosted dashboard
// last answered. A source that lands after its round is published with these.
let desktop;
let push = null;
let remoteProviders = [];
let refreshPromise = null;
let refreshIsForced = false;
// Why the last reading could not be stored, so that a database which stays
// broken is reported once and not on every cycle.
let historyFailure = null;
let billingCycleWarned = false;

// How long a round waits for its sources before it is published. A source
// that has not answered by then keeps the reading it had and is shown as soon
// as it does answer: a vendor that hangs holds back nobody else.
const ROUND_WAIT_MS = 3_000;
const MAX_REFRESH_BODY_BYTES = 65_536;
const MAX_LOGGED_FAILURES = 200;

async function pushRemoteSnapshot(snapshot, { url, token }) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
    throw new Error("Cloud sync URL must use credential-free HTTPS");
  }
  const outgoing = outboundSnapshot(snapshot);
  const body = JSON.stringify(outgoing);
  const bytes = Buffer.byteLength(body, "utf8");
  let status = 0;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
      },
      body,
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    });
    status = response.status;
    await response.body?.cancel?.().catch(() => {});
    if (!response.ok) {
      throw new Error(`Cloud sync returned HTTP ${response.status}`);
    }
  } finally {
    recordOutboundUpload({
      at: new Date().toISOString(),
      destination: `${endpoint.origin}${endpoint.pathname}`,
      kind: "cloud_snapshot_push",
      bytes,
      status,
      summary: `${outgoing.providers.length} provider snapshots`,
      payload: outgoing,
    });
  }
}

const cloudPush = cloudChannel("Cloud sync", pushRemoteSnapshot);
const cloudRead = cloudChannel("Reading the hosted dashboard", async () => {
  const { providers, error } = await collectRemoteSnapshotProviders(process.env);
  remoteProviders = providers;
  if (latest.generatedAt) publish();
  if (error) throw error;
});

function publish() {
  // A source that lands while the settings cannot be read is not shown.
  if (!desktop) return;
  const collected = accountCards(
    shownLocalProviders(),
    remoteProviders.filter(
      (provider) => sourceConfiguration(splitAccountId(provider.id).base, desktop, process.env).mode !== "off",
    ),
    desktop,
  );
  const generatedAt = new Date();
  if (history) {
    try {
      history.save(collected, generatedAt);
      historyFailure = null;
    } catch (error) {
      const reason = error?.message || "unknown error";
      if (reason !== historyFailure) console.warn(`Failed to write history: ${reason}`);
      historyFailure = reason;
    }
  }
  // After the save, so this cycle's reading is part of the spend it reports.
  const priced = history ? withBalanceSpend(collected, history, generatedAt) : collected;
  let timed = priced;
  try {
    timed = withBillingCycles(priced, history, generatedAt);
    billingCycleWarned = false;
  } catch {
    // Losing the previous billing boundary must not interrupt live readings.
    if (!billingCycleWarned) {
      billingCycleWarned = true;
      console.warn("Billing period unavailable, using provider durations");
    }
  }
  const providers = withGauges(timed);
  // Only the directions that are set up: without this a hosted copy that has
  // stopped updating looks the same from here as one that is current.
  const cloud = {
    ...(push ? { push: cloudPush.status } : {}),
    ...(process.env.USAGE_HUB_CLOUD_URL?.trim() ? { read: cloudRead.status } : {}),
  };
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
      // How often a round is due, so that a client can tell a collector set
      // to a long interval from one that has stopped making rounds.
      pollIntervalMs: POLL_INTERVAL_MS,
      ...(Object.keys(cloud).length ? { cloud } : {}),
    },
    providers,
  };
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
    push = await loadPrivateEnvironment();
    try {
      desktop = await readDesktopPreferences();
    } catch (error) {
      // Nothing is read without the settings. The cards stay as they were,
      // and the snapshot says what has happened: every client reads it, and
      // none reads the log.
      desktop = null;
      if (latest.collector.message !== error.message) console.warn(error.message);
      latest = {
        ...latest,
        generatedAt: new Date().toISOString(),
        collector: { ...latest.collector, state: "error", message: error.message },
      };
      return latest;
    }
    if (process.env.USAGE_HUB_CLOUD_URL?.trim()) void cloudRead.run({ force: forceLocal });
    else remoteProviders = [];
    let published = false;
    const round = collectLocalProviders(process.env, {
      force: forceLocal,
      desktop,
      onProgress: () => {
        if (published) publish();
      },
    });
    const settled = round.then(
      () => true,
      (error) => {
        console.warn(`Local collection failed: ${error?.message || "unknown error"}`);
        return false;
      },
    );
    let waitTimer;
    const complete = await Promise.race([
      settled,
      new Promise((resolve) => {
        waitTimer = setTimeout(resolve, ROUND_WAIT_MS, false);
        waitTimer.unref();
      }),
    ]);
    clearTimeout(waitTimer);
    // With nothing read yet, a first round is still starting, not empty.
    if (complete || shownLocalProviders().length) {
      publish();
      if (push) void cloudPush.run({ force: forceLocal }, latest, push);
    }
    published = true;
    if (!complete) {
      void settled.then((ok) => {
        if (ok && desktop && push && latest.generatedAt) {
          void cloudPush.run({ force: false }, latest, push);
        }
      });
    }
    return latest;
  })().finally(() => {
    refreshPromise = null;
    refreshIsForced = false;
  });
  return refreshPromise;
}

function corsHeaders(origin) {
  if (origin && ALLOWED_BROWSER_ORIGINS.has(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-League-Local",
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

function sendJson(response, status, payload, origin = "", extraHeaders = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(origin),
    ...extraHeaders,
  });
  response.end(JSON.stringify(payload));
}

// Stops DNS rebinding: a web page that points its own domain at 127.0.0.1 still
// sends that domain as Host.
function allowedHostHeader(host) {
  const port = server.address()?.port || PORT;
  const normalized = String(host || "").toLowerCase();
  if (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  ) {
    return true;
  }
  return port === 80 && (normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]");
}

function allowedBrowserOrigin(request) {
  const origin = request.headers.origin || "";
  if (origin) return ALLOWED_BROWSER_ORIGINS.has(origin);
  const site = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  return site !== "cross-site";
}

function isDesktopOnlyViolation(request) {
  const site = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  return Boolean(request.headers.origin) || (site !== "" && site !== "none");
}

function logFailureOnce(method, pathname, message) {
  if (loggedFailures.has(message)) return;
  if (loggedFailures.size < MAX_LOGGED_FAILURES) loggedFailures.add(message);
  console.warn(`${method} ${pathname} failed: ${message}`);
}

const loggedFailures = new Set();

// What each address answers to. A known address asked the wrong way is told
// so, with the right ways, instead of "no such address".
const ROUTE_METHODS = {
  "/muse": "GET, HEAD, POST",
  "/healthz": "GET, HEAD",
  "/api/resets": "GET, HEAD",
  "/api/usage": "GET, HEAD",
  "/api/history": "GET, HEAD",
  "/api/sources": "GET, HEAD",
  "/api/widget": "GET, HEAD",
  "/api/refresh": "POST",
};

const DESKTOP_ONLY_ROUTES = new Set(["/api/sources", "/api/resets"]);

// Only programs on this computer are served, also when USAGE_HUB_HOST binds a
// wider address. The Host rule does not see to that: a caller on the network
// can send whatever Host it likes.
const LOCAL_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const server = createServer(async (request, response) => {
  const origin = request.headers.origin || "";
  if (!LOCAL_PEERS.has(request.socket.remoteAddress) || !allowedHostHeader(request.headers.host)) {
    sendJson(response, 403, { error: "host_not_allowed" }, origin);
    return;
  }

  if (await handleCloudSyncRequest(request, response, {
    client: cloudSync,
    readLocalQuotaHourly: () => (history ? history.recent(24 * 31) : []),
    allowedOrigins: ALLOWED_BROWSER_ORIGINS,
  })) {
    return;
  }

  if (await handleOutboundInspectorRequest(request, response, {
    env: process.env,
    readLocalQuotaHourly: () => (history ? history.recent(24 * 31) : []),
    getCloudSyncStatus: () => cloudSync.getStatus(),
    allowedOrigins: ALLOWED_BROWSER_ORIGINS,
  })) {
    return;
  }

  // Not every request target is a URL: one can make the parser throw, and a
  // web page can send it. Outside a try, that would end the process. The
  // target is appended to the Host checked above and not resolved against it:
  // "//evil.example/muse", which any page can send, would otherwise be read as
  // a request to that server, and the form and the League compare a request's
  // Origin with this URL's.
  let url;
  try {
    if (!request.url?.startsWith("/")) throw new Error("not a path");
    url = new URL(`http://${request.headers.host}${request.url}`);
  } catch {
    sendJson(response, 400, { error: "bad_request" }, origin);
    return;
  }

  if (request.method === "OPTIONS") {
    if (!allowedBrowserOrigin(request) || (origin && DESKTOP_ONLY_ROUTES.has(url.pathname))) {
      sendJson(response, 403, { error: "origin_not_allowed" }, origin);
      return;
    }
    response.writeHead(204, corsHeaders(origin));
    response.end();
    return;
  }

  // HEAD is GET without the body, which Node leaves out by itself.
  const method = request.method === "HEAD" ? "GET" : request.method;
  try {
    if (url.pathname === "/league" || url.pathname.startsWith("/league/")) {
      await serveLeague(request, response, url);
      return;
    }
    if (url.pathname === "/muse" && (method === "GET" || method === "POST")) {
      const settings = sourceConfiguration("muse", await readDesktopPreferences(), process.env);
      const path = settings.mode === "off" ? null : settings.env.USAGE_HUB_MUSE_FILE?.trim();
      if (!path) {
        sendJson(response, 404, {
          error: "muse_not_configured",
          message: "Muse manual entry is off. Set USAGE_HUB_MUSE_FILE, or switch Meta Muse on in the macOS app.",
        }, origin);
        return;
      }
      if (method === "POST" &&
          (origin !== url.origin || !/^application\/x-www-form-urlencoded\s*(;|$)/i.test(request.headers["content-type"] ?? ""))) {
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
    if (method === "GET" && url.pathname === "/api/widget") {
      if (!allowedBrowserOrigin(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const desktopPrefs = await readDesktopPreferences();
      const sources = desktopPrefs?.sources;
      const visible = latest.providers.filter((provider) => {
        const base = splitAccountId(provider.id).base;
        if (sources && typeof sources === "object" && Object.hasOwn(sources, base) && sources[base]?.mode === "off") {
          return false;
        }
        return sourceConfiguration(base, desktopPrefs, process.env).mode !== "off";
      });
      sendJson(response, 200, widgetSnapshot({ providers: visible }, desktopPrefs.widgetEnabled, Date.now(), desktopPrefs.language), origin);
      return;
    }
    if (method === "GET" && url.pathname === "/healthz") {
      // `ok` says that the collector runs; `state` says whether it collects.
      sendJson(response, 200, {
        ok: true,
        version: HUB_VERSION,
        host: hostname(),
        generatedAt: latest.generatedAt,
        state: latest.collector.state,
        ...(latest.collector.message ? { message: latest.collector.message } : {}),
      }, origin);
      return;
    }
    if (method === "GET" && url.pathname === "/api/resets") {
      // Only requested by the calendar on this Mac. Never put local history
      // on the sync payload or contact an external announcement service here.
      if (isDesktopOnlyViolation(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
      } else if (!history?.database) {
        sendJson(response, 503, { error: "history_unavailable" }, origin);
      } else {
        const recentWeekly = url.searchParams.get("recent") === "weekly";
        try {
          sendJson(response, 200, localResetEvents(history, latest.providers, new Date(), { recentWeekly }), origin);
        } catch (error) {
          logFailureOnce(request.method, url.pathname, error?.message || "history_unavailable");
          sendJson(response, 503, { error: "history_unavailable" }, origin);
        }
      }
      return;
    }
    if (method === "GET" && url.pathname === "/api/usage") {
      sendJson(response, 200, latest, origin);
      return;
    }
    if (method === "GET" && url.pathname === "/api/sources") {
      // For the desktop app only: it names local paths, so no web page,
      // the dashboard's included, gets to read it. A page's <script> or <img>
      // sends no Origin, but the browser still says where it comes from:
      // another site, or another port of this computer ("same-site").
      if (isDesktopOnlyViolation(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      sendJson(response, 200, {
        version: HUB_VERSION,
        sources: await describeSources(await readDesktopPreferences(), process.env),
      }, origin);
      return;
    }
    if (method === "GET" && url.pathname === "/api/history") {
      const now = new Date();
      const result = history
        ? history.queryHistory({
            hours: url.searchParams.get("hours"),
            range: url.searchParams.get("range"),
            since: url.searchParams.get("since"),
            provider: url.searchParams.get("provider"),
            now,
          })
        : {
            hours: 168,
            range: "168h",
            bucketSeconds: 300,
            truncated: false,
            oldestCapturedAt: null,
            retentionMode: "unlimited",
            retentionDays: null,
            points: [],
          };
      sendJson(response, 200, {
        generatedAt: now.toISOString(),
        ...result,
      }, origin);
      return;
    }
    if (method === "POST" && url.pathname === "/api/refresh") {
      if (!allowedBrowserOrigin(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const declaredLength = request.headers["content-length"];
      if (declaredLength !== undefined) {
        const length = Number(declaredLength);
        if (!Number.isFinite(length) || length < 0 || length > MAX_REFRESH_BODY_BYTES) {
          sendJson(response, 413, { error: "payload_too_large" }, origin, { Connection: "close" });
          return;
        }
      }
      const extraHeaders = request.headers["transfer-encoding"] ? { Connection: "close" } : {};
      sendJson(response, 200, await refresh({ forceLocal: true }), origin, extraHeaders);
      return;
    }
    const allowed = Object.hasOwn(ROUTE_METHODS, url.pathname) ? ROUTE_METHODS[url.pathname] : null;
    if (allowed) {
      response.setHeader("Allow", allowed);
      sendJson(response, 405, { error: "method_not_allowed" }, origin);
      return;
    }
    sendJson(response, 404, { error: "not_found" }, origin);
  } catch (error) {
    const message = error?.message || "Collector failed";
    // Clients poll: one line per kind of failure, not one per request.
    logFailureOnce(request.method, url.pathname, message);
    if (!response.headersSent && !response.writableEnded) {
      sendJson(response, 500, { error: "collector_error", message: withoutLocalDetails(message) }, origin);
    } else if (!response.writableEnded && !response.destroyed) {
      response.end();
    }
  }
});

// Tight local-only server limits to prevent slowloris or header stalls.
server.headersTimeout = 10_000;
server.requestTimeout = 60_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;
server.on("clientError", (error, socket) => {
  if (error?.code === "ECONNRESET" || !socket.writable) return;
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});

function exitBecausePortIsTaken() {
  console.error(
    `Port ${PORT} is already in use, perhaps by another program or collector. ` +
      `Stop that program and start again, or set USAGE_HUB_PORT to move both ` +
      `the collector and local web dashboard.`,
  );
  process.exit(1);
}

// macOS lets one address be bound while another program holds the port on
// every address, and from then on hands this process that program's local
// traffic. Listening would not fail, so ask first whether anything answers.
const probeHost = HOST === "0.0.0.0" ? "127.0.0.1" : HOST === "::" ? "::1" : HOST;
const taken = await new Promise((resolve) => {
  const probe = connect({ host: probeHost, port: PORT });
  const finish = (answer) => {
    probe.destroy();
    resolve(answer);
  };
  probe.setTimeout(1_000, () => finish(false));
  probe.once("error", () => finish(false));
  probe.once("connect", () => finish(true));
});
if (taken) exitBecausePortIsTaken();

// What else keeps the collector from listening, in a sentence each.
const LISTEN_FAILURES = {
  EACCES: `Port ${PORT} is reserved for the system. Set USAGE_HUB_PORT to one above 1023.`,
  EADDRNOTAVAIL: `USAGE_HUB_HOST=${HOST} is not an address of this computer.`,
  EAFNOSUPPORT: `USAGE_HUB_HOST=${HOST} uses an address family not supported on this computer.`,
  ENOTFOUND: `USAGE_HUB_HOST=${HOST} is not a name this computer knows.`,
};

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") exitBecausePortIsTaken();
  if (!error?.code || !Object.hasOwn(LISTEN_FAILURES, error.code)) throw error;
  console.error(LISTEN_FAILURES[error.code]);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  history = createHistoryStore();
  tokScale.start();
  leagueCheckpoint = scheduleLeagueHistoryCheckpoint({
    scan,
    env: process.env,
  });
  cloudSync.startAutoSync({
    readLocalQuotaHourly: () => (history ? history.recent(24 * 31) : []),
  });
  // The address really bound: a name such as "localhost" can mean ::1 alone,
  // where neither the web dashboard nor the macOS app looks.
  const { address, family } = server.address();
  console.log(`AI Usage Dashboard collector: http://${family === "IPv6" ? `[${address}]` : address}:${PORT}`);
  // `ai-usage-hub` shows its address only once this collector holds its port.
  // Asking the port would not tell it from another collector already there.
  process.send?.("listening");
  if (!["127.0.0.1", "localhost", "::1"].includes(HOST)) {
    console.warn(`USAGE_HUB_HOST=${HOST} does not open the collector to other computers: only this one is answered.`);
  }
  // Only now: a collector that cannot listen asks no vendor anything.
  void refresh().catch((error) => {
    console.warn(
      `Initial refresh failed; retrying next cycle: ${error?.message || "unknown error"}`,
    );
  });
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

// The menu bar app passes its own pid. If the app is killed without the
// chance to stop this process, the collector is re-parented; stop then, so a
// later launch starts current code instead of adopting a stale collector.
// When launched with an IPC channel (e.g. by `ai-usage-hub`), disconnect fires
// immediately (0ms) if the parent dies, keeping ownerInterval as a fallback.
if (process.connected) {
  process.on("disconnect", () => shutdown("parent IPC disconnected"));
}
const ownerPid = Number(process.env.USAGE_HUB_OWNER_PID);
const ownerInterval = Number.isInteger(ownerPid) && ownerPid > 1
  ? setInterval(() => {
      if (process.ppid !== ownerPid) shutdown("the app that started it is gone");
    }, 5_000).unref()
  : null;

// How long a request that is under way gets to finish once the collector has
// been told to stop.
const SHUTDOWN_GRACE_MS = 2_000;
let stopping = false;
let exited = false;

function exit() {
  if (exited) return;
  exited = true;
  try {
    history?.close();
  } finally {
    process.exit(0);
  }
}

function shutdown(reason) {
  // Asked a second time: stop now.
  if (stopping) exit();
  stopping = true;
  // The log is where a collector that is no longer there gets explained.
  try {
    console.log(`Collector stopping at ${new Date().toISOString()}: ${reason}.`);
  } catch {
    // Parent stdout pipe may already be closed (EPIPE); still close SQLite cleanly.
  }
  tokScale.stop();
  leagueCheckpoint?.stop();
  cloudSync.stopAutoSync();
  wakes.stop();
  clearInterval(interval);
  if (ownerInterval) clearInterval(ownerInterval);
  server.close(exit);
  // Drop idle keep-alive sockets immediately so normal shutdown does not wait
  // the full grace period while active requests finish.
  server.closeIdleConnections?.();
  // A client that stalls in the middle of a request would otherwise keep the
  // process alive for as long as it likes: neither the macOS app nor the
  // command line asks twice, and a replacement would start beside it.
  setTimeout(() => {
    server.closeAllConnections();
    setTimeout(exit, 250).unref();
  }, SHUTDOWN_GRACE_MS).unref();
}

// SIGHUP too: a closed terminal would otherwise end the collector mid-write.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => shutdown(`received ${signal}`));
}
