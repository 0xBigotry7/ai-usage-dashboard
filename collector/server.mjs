import { localResetEvents } from "./reset-events.mjs";
import { withBillingCycles } from "./billing-cycle.mjs";
import { tokScale } from "./league/tokscale.mjs";
import { serveLeague } from "./league/route.mjs";
import { accountCards } from "./account-cards.mjs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { hostname } from "node:os";
import { collectLocalProviders, shownLocalProviders } from "./providers/index.mjs";
import { collectRemoteSnapshotProviders } from "./providers/remote-snapshot.mjs";
import { createHistoryStore, withBalanceSpend } from "./history.mjs";
import { branding, withGauges } from "./gauge.mjs";
import { cloudChannel, CLOUD_TIMEOUT_MS } from "./cloud-channel.mjs";
import { readDesktopPreferences, sourceConfiguration, widgetSnapshot } from "./desktop-preferences.mjs";
import { serveMuseForm } from "./muse-form.mjs";
import { outboundSnapshot } from "./outbound-snapshot.mjs";
import { describeSources } from "./source-inventory.mjs";
import { loadPrivateEnvironment } from "./private-env.mjs";
import { HUB_VERSION, resolvePollIntervalMs } from "./shared.mjs";
import { watchForWakes } from "./sleep-watch.mjs";

const HOST = process.env.USAGE_HUB_HOST || "127.0.0.1";
const PORT = Number(process.env.USAGE_HUB_PORT?.trim() || 4317);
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

// How long a round waits for its sources before it is published. A source
// that has not answered by then keeps the reading it had and is shown as soon
// as it does answer: a vendor that hangs holds back nobody else.
const ROUND_WAIT_MS = 3_000;

async function pushRemoteSnapshot(snapshot, { url, token }) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:") {
    throw new Error("Cloud sync URL must use HTTPS");
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
    },
    body: JSON.stringify(outboundSnapshot(snapshot)),
    signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Cloud sync returned HTTP ${response.status}`);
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
    remoteProviders.filter(p => sourceConfiguration(p.id, desktop, process.env).mode !== "off"),
    desktop,
  );
  const generatedAt = new Date();
  try {
    history.save(collected, generatedAt);
    historyFailure = null;
  } catch (error) {
    const reason = error?.message || "unknown error";
    if (reason !== historyFailure) console.warn(`Failed to write history: ${reason}`);
    historyFailure = reason;
  }
  // After the save, so this cycle's reading is part of the spend it reports.
  const priced = withBalanceSpend(collected, history, generatedAt);
  let timed = priced;
  try {
    timed = withBillingCycles(priced, history, generatedAt);
  } catch {
    // Losing the previous billing boundary must not interrupt live readings.
    console.warn("Billing period unavailable, using provider durations");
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
    const complete = await Promise.race([
      round.then(() => true),
      new Promise((resolve) => setTimeout(resolve, ROUND_WAIT_MS, false)),
    ]);
    // With nothing read yet, a first round is still starting, not empty.
    if (complete || shownLocalProviders().length) {
      publish();
      if (push) void cloudPush.run({ force: forceLocal }, latest, push);
    }
    published = true;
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
    "Access-Control-Allow-Headers": "Content-Type, X-League-Local",
    Vary: "Origin",
  };
}

function sendJson(response, status, payload, origin = "") {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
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
  if (request.method === "OPTIONS") {
    if (origin && !ALLOWED_BROWSER_ORIGINS.has(origin)) {
      sendJson(response, 403, { error: "origin_not_allowed" }, origin);
      return;
    }
    response.writeHead(204, corsHeaders(origin));
    response.end();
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
      if (origin && !ALLOWED_BROWSER_ORIGINS.has(origin)) {
        sendJson(response, 403, {error: "origin_not_allowed"}, origin);
        return;
      }
      const {widgetEnabled, language, sources} = await readDesktopPreferences();
      const visible = latest.providers.filter(p => sources[p.id.replace(/--.*$/, "")]?.mode !== "off");
      sendJson(response, 200, widgetSnapshot({providers: visible}, widgetEnabled, Date.now(), language), origin);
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
      if (origin || ["cross-site", "same-site"].includes(request.headers["sec-fetch-site"])) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
      } else if (!history.database) {
        sendJson(response, 503, { error: "history_unavailable" }, origin);
      } else {
        const recentWeekly = url.searchParams.get("recent") === "weekly";
        sendJson(response, 200, localResetEvents(history, latest.providers, new Date(), { recentWeekly }), origin);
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
      if (origin || ["cross-site", "same-site"].includes(request.headers["sec-fetch-site"])) {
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
      sendJson(response, 200, {
        generatedAt: new Date().toISOString(),
        points: history.recent(url.searchParams.get("hours"), url.searchParams.get("since")),
      }, origin);
      return;
    }
    if (method === "POST" && url.pathname === "/api/refresh") {
      if (origin && !ALLOWED_BROWSER_ORIGINS.has(origin)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      sendJson(response, 200, await refresh({ forceLocal: true }), origin);
      return;
    }
    const allowed = ROUTE_METHODS[url.pathname];
    if (allowed) {
      response.setHeader("Allow", allowed);
      sendJson(response, 405, { error: "method_not_allowed" }, origin);
      return;
    }
    sendJson(response, 404, { error: "not_found" }, origin);
  } catch (error) {
    const message = error?.message || "Collector failed";
    // Clients poll: one line per kind of failure, not one per request.
    if (!loggedFailures.has(message)) {
      loggedFailures.add(message);
      console.warn(`${request.method} ${url.pathname} failed: ${message}`);
    }
    sendJson(response, 500, { error: "collector_error", message }, origin);
  }
});

function exitBecausePortIsTaken() {
  console.error(
    `Port ${PORT} is already in use, perhaps by another collector. Stop that ` +
      `program and start again. USAGE_HUB_PORT can move this collector, but the ` +
      `web dashboard and the macOS app only look on port 4317.`,
  );
  process.exit(1);
}

// macOS lets one address be bound while another program holds the port on
// every address, and from then on hands this process that program's local
// traffic. Listening would not fail, so ask first whether anything answers.
const taken = await new Promise((resolve) => {
  const probe = connect({ host: HOST, port: PORT });
  probe.once("error", () => resolve(false));
  probe.once("connect", () => {
    probe.destroy();
    resolve(true);
  });
});
if (taken) exitBecausePortIsTaken();

// What else keeps the collector from listening, in a sentence each.
const LISTEN_FAILURES = {
  EACCES: `Port ${PORT} is reserved for the system. Set USAGE_HUB_PORT to one above 1023.`,
  EADDRNOTAVAIL: `USAGE_HUB_HOST=${HOST} is not an address of this computer.`,
  ENOTFOUND: `USAGE_HUB_HOST=${HOST} is not a name this computer knows.`,
};

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") exitBecausePortIsTaken();
  if (!LISTEN_FAILURES[error?.code]) throw error;
  console.error(LISTEN_FAILURES[error.code]);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  tokScale.start();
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

// How long a request that is under way gets to finish once the collector has
// been told to stop.
const SHUTDOWN_GRACE_MS = 2_000;
let stopping = false;

function exit() {
  try {
    history.close();
  } finally {
    process.exit(0);
  }
}

function shutdown(reason) {
  // Asked a second time: stop now.
  if (stopping) exit();
  stopping = true;
  // The log is where a collector that is no longer there gets explained.
  console.log(`Collector stopping at ${new Date().toISOString()}: ${reason}.`);
  tokScale.stop();
  wakes.stop();
  clearInterval(interval);
  server.close(exit);
  // A client that stalls in the middle of a request would otherwise keep the
  // process alive for as long as it likes: neither the macOS app nor the
  // command line asks twice, and a replacement would start beside it.
  setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref();
}

// SIGHUP too: a closed terminal would otherwise end the collector mid-write.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => shutdown(`received ${signal}`));
}

// The menu bar app passes its own pid. If the app is killed without the
// chance to stop this process, the collector is re-parented; stop then, so a
// later launch starts current code instead of adopting a stale collector.
const ownerPid = Number(process.env.USAGE_HUB_OWNER_PID);
if (Number.isInteger(ownerPid) && ownerPid > 1) {
  setInterval(() => {
    if (process.ppid !== ownerPid) shutdown("the app that started it is gone");
  }, 5_000).unref();
}
