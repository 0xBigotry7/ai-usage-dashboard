import { watchFile, unwatchFile } from "node:fs";
import { acquireCollectorLock } from "./collector-lock.mjs";
import { stopProviderTools } from "./provider-refresh.mjs";
import { runScansOutside, stopScans } from "./scan-child.mjs";
import { networkPolicy, policyFile } from "./network-policy.mjs";
import { localResetEvents } from "./reset-events.mjs";
import { withBillingCycles } from "./billing-cycle.mjs";
import { tokScale } from "./league/tokscale.mjs";
import { scan, serveLeague } from "./league/route.mjs";
import { createMonthReader } from "./league/month.mjs";
import { scheduleLeagueHistoryCheckpoint } from "./league/history.mjs";
import { boardSources } from "./league/stats.mjs";
import { accountCards } from "./account-cards.mjs";
import { splitAccountId } from "./accounts.mjs";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { connect } from "node:net";
import { hostname } from "node:os";
import { awaitingLocalReading, collectLocalProviders, firstReadings, isCollected, pendingCodexQuota, shownLocalProviders } from "./providers/index.mjs";
import { createRemoteSnapshotReader } from "./providers/remote-snapshot.mjs";
import { createHistoryStore, withBalanceSpend } from "./history.mjs";
import { branding, withGauges } from "./gauge.mjs";
import { cloudChannel, CLOUD_TIMEOUT_MS } from "./cloud-channel.mjs";
import { createCloudSyncClient, handleCloudSyncRequest } from "./cloud-sync.mjs";
import { createFleetHubStore, handleFleetHubRequest } from "./fleet-merge.mjs";
import {
  computeRollingWallClockBurnRate,
  createLiveTokenRateGroupTracker,
  LIVE_RATE_HISTORY_MS,
} from "./burn-rate.mjs";
import { summarizeProvidersCost } from "./pricing.mjs";
import {
  CURRENCY_META,
  FLOOR_RATES,
  SUPPORTED_CURRENCIES,
  formatCurrency,
  getExchangeRates,
  normalizeCurrencyCode,
} from "./exchange-rates.mjs";
import {
  OFFICIAL_PLAN_PRESETS,
  computePaybackSummary,
  inferSubscriptionsFromProviders,
  normalizeLimitProvider,
  readSubscriptions,
  saveSubscriptions,
} from "./subscriptions.mjs";
import { EXPORT_FILES, UTF8_BOM, buildExportFromCollector } from "./exporter.mjs";
import {
  handleOutboundInspectorRequest,
  recordOutboundUpload,
  wrapCloudSyncFetch,
} from "./outbound-inspector.mjs";
import { readDesktopPreferences, sourceConfiguration, widgetSnapshot } from "./desktop-preferences.mjs";
import { serveMuseForm } from "./muse-form.mjs";
import { outboundSnapshot, withoutLocalDetails } from "./outbound-snapshot.mjs";
import { claudeCards, claudeLines, turnOff, turnOn, turnOnByItself } from "./claude-line.mjs";
import { keyRefusal, localKey } from "./local-key.mjs";
import { describeSources } from "./source-inventory.mjs";
import { withDiscovered } from "./discovery.mjs";
import { createToolUpdates } from "./tool-updates.mjs";
import { loadPrivateEnvironment } from "./private-env.mjs";
import { HUB_VERSION, OPENCODE_GO_TOKENS, resolvePollIntervalMs } from "./shared.mjs";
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
// `burnrings` hands both processes the same environment.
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
// From here on the weekly log scans run in a process that ends with each
// round and hands its memory back. USAGE_HUB_SCAN_IN_PROCESS=1 keeps them here.
runScansOutside();

// Opened once the collector holds its port, so a second launch on an occupied
// port never touches or contends on ~/.usage-hub/usage.db.
let collectorLock;
let history = null;
let leagueCheckpoint = null;
const cloudSync = createCloudSyncClient({
  env: process.env,
  fetchImpl: wrapCloudSyncFetch(),
  canUseCloud: () => networkPolicy().cloud,
  prepareOverview: async (now) => {
    if (desktop) await readLocalMonth(now);
  },
  readOverviewRows: (settings, env, now) => readMonth.syncRows(settings, env, now),
});
const toolUpdates = createToolUpdates();
const fleetStore = createFleetHubStore({ syncSessionTitles: false });
const burnRateTracker = createLiveTokenRateGroupTracker();
const wallClockSamples = [];
const lastLocalTodayTokensByProvider = new Map();
let goTokensApart = false;
const MAX_WALL_CLOCK_SAMPLES = 600;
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
let firstRound = true;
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
  if (!networkPolicy().cloud) return;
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
      signal: AbortSignal.any([snapshotUploads.signal, AbortSignal.timeout(CLOUD_TIMEOUT_MS)]),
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
const cloudRead = createRemoteSnapshotReader({
  onChange() { if (latest.generatedAt) publish(); },
});

function roundRate1(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 10) / 10
    : null;
}

function updateBurnRateFromProviders(providers, nowMs) {
  let timedTokens = 0;
  let timedOutputTokens = 0;
  let timedDurationMs = 0;
  let wallClockDeltaTokens = 0;
  const seenProviders = new Set();
  const modelThroughput = {};
  // OpenCode's tokens moving to or from the Go plan's card are no new use.
  if (goTokensApart !== providers.some((provider) => provider?.[OPENCODE_GO_TOKENS])) {
    goTokensApart = !goTokensApart;
    for (const id of ["opencode-go", "opencode-local"]) lastLocalTodayTokensByProvider.delete(id);
  }

  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || typeof provider !== "object") continue;
    const providerId = typeof provider.id === "string" && provider.id ? provider.id : null;
    const estimates = Array.isArray(provider.tokenEstimates)
      ? provider.tokenEstimates
      : provider.tokenUsage
        ? [provider.tokenUsage]
        : [];
    const todayEst =
      estimates.find((entry) => entry?.periodId === "today") ||
      (provider.tokenUsage?.periodId === "today" ? provider.tokenUsage : null);
    if (!todayEst || typeof todayEst !== "object") continue;

    if (providerId && typeof todayEst.totalTokens === "number" && Number.isFinite(todayEst.totalTokens) && todayEst.totalTokens >= 0) {
      seenProviders.add(providerId);
      const prev = lastLocalTodayTokensByProvider.get(providerId);
      if (prev === undefined) {
        // First time this provider reports today's count: baseline without emitting a cold-start spike.
        lastLocalTodayTokensByProvider.set(providerId, todayEst.totalTokens);
      } else if (todayEst.totalTokens < prev) {
        // Midnight reset or log re-baseline for this provider.
        lastLocalTodayTokensByProvider.set(providerId, todayEst.totalTokens);
      } else if (todayEst.totalTokens > prev) {
        wallClockDeltaTokens += todayEst.totalTokens - prev;
        lastLocalTodayTokensByProvider.set(providerId, todayEst.totalTokens);
      }
    }
    if (typeof todayEst.durationMs === "number" && Number.isFinite(todayEst.durationMs) && todayEst.durationMs > 0) {
      timedDurationMs += todayEst.durationMs;
      timedTokens += Number.isFinite(todayEst.timedTokens) ? todayEst.timedTokens : 0;
      timedOutputTokens += Number.isFinite(todayEst.timedOutputTokens) ? todayEst.timedOutputTokens : 0;
    }
    if (Array.isArray(todayEst.models)) {
      for (const model of todayEst.models) {
        if (!model || typeof model !== "object") continue;
        if (typeof model.durationMs !== "number" || !Number.isFinite(model.durationMs) || model.durationMs <= 0) {
          continue;
        }
        const label = String(model.model || model.label || model.id || "").trim();
        if (!label) continue;
        const entry = modelThroughput[label] ?? { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
        entry.timedTokens += Number.isFinite(model.timedTokens) ? model.timedTokens : 0;
        entry.timedOutputTokens += Number.isFinite(model.timedOutputTokens) ? model.timedOutputTokens : 0;
        entry.timedDurationMs += model.durationMs;
        modelThroughput[label] = entry;
      }
    }
  }

  burnRateTracker.updateDevice(
    "local",
    {
      timedTokens,
      timedOutputTokens,
      timedDurationMs,
      ...(Object.keys(modelThroughput).length ? { modelThroughput } : {}),
    },
    nowMs,
  );

  if (wallClockDeltaTokens > 0) {
    wallClockSamples.push({ at: nowMs, tokens: wallClockDeltaTokens });
  }
  for (const id of [...lastLocalTodayTokensByProvider.keys()]) {
    if (!seenProviders.has(id) && lastLocalTodayTokensByProvider.size > 64) {
      lastLocalTodayTokensByProvider.delete(id);
    }
  }

  const cutoff = nowMs - LIVE_RATE_HISTORY_MS;
  while (wallClockSamples.length > 0 && wallClockSamples[0].at < cutoff) {
    wallClockSamples.shift();
  }
  while (wallClockSamples.length > MAX_WALL_CLOCK_SAMPLES) {
    wallClockSamples.shift();
  }
}

function readBurnRatePayload(nowMs = Date.now()) {
  const nativeReading = burnRateTracker.read(nowMs);
  if (nativeReading.burn !== null || nativeReading.speed !== null) {
    return {
      tokensPerMinute: roundRate1(nativeReading.burn),
      outputTokensPerSecond: roundRate1(nativeReading.speed),
      idle: !nativeReading.active,
      basis: "native_timed",
    };
  }
  const wall = computeRollingWallClockBurnRate(wallClockSamples, nowMs);
  if (wall.active && wall.wallClockTpm > 0) {
    return {
      tokensPerMinute: roundRate1(wall.wallClockTpm),
      outputTokensPerSecond: null,
      idle: false,
      basis: "wall_clock",
    };
  }
  return {
    tokensPerMinute: null,
    outputTokensPerSecond: null,
    idle: true,
    basis: "none",
  };
}

const readMonth = createMonthReader(scan);
const readLocalMonth = (nowMs) => readMonth(shownLocalProviders(), desktop, process.env, nowMs);

function paybackBalances(providers) {
  const balancesByProvider = {};
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || typeof provider !== "object") continue;
    const value = provider.balance?.value;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      const providerKey = normalizeLimitProvider(provider.id) || provider.id;
      if (providerKey && !Object.hasOwn(balancesByProvider, providerKey)) {
        balancesByProvider[providerKey] = {
          remaining: value,
          currency: provider.balance?.unit || "USD",
        };
      }
    }
  }
  return balancesByProvider;
}

function summarizeInferredEntries(inferredEntries = []) {
  return inferredEntries.map((entry) => ({
    id: entry.id,
    provider: entry.provider,
    label: entry.label,
    currency: entry.currency,
    amountMinor: entry.amountMinor,
    interval: entry.interval,
    intervalCount: entry.intervalCount,
    source: "auto",
  }));
}

function stripAutoInferredEntries(raw) {
  if (Array.isArray(raw)) {
    return raw.filter((entry) => !(entry && typeof entry === "object" && entry.source === "auto"));
  }
  if (raw && typeof raw === "object" && Array.isArray(raw.entries)) {
    return {
      ...raw,
      entries: raw.entries.filter(
        (entry) => !(entry && typeof entry === "object" && entry.source === "auto"),
      ),
    };
  }
  return raw;
}

function formatPaybackObject(paybackRaw, { scope, windowFrom, windowTo, incompleteProviders, inferredEntries, includesCloudDevices, deviceCount }) {
  return {
    scope,
    windowDays: 30,
    windowFrom,
    windowTo,
    includesCloudDevices,
    deviceCount,
    monthlyPaidUsd: paybackRaw.totals.pairedPaidUsd,
    monthlyUsageUsd: paybackRaw.totals.pairedUsageCostUsd,
    excludedProviders: paybackRaw.totals.excludedProviders,
    incompleteProviders,
    valueMultiple: paybackRaw.totals.valueMultiple,
    positiveRoi: paybackRaw.totals.positiveRoi,
    autoDetectedCount: inferredEntries.length,
    inferredEntries: summarizeInferredEntries(inferredEntries),
    byProvider: paybackRaw.providers.map((row) => ({
      provider: row.provider,
      monthlyPaidUsd: row.monthlyPaidUsd,
      monthlyUsageUsd: row.usageCostUsd,
      usageCostUsd: row.usageCostUsd,
      valueMultiple: row.valueMultiple,
      formattedMultiple: row.formattedMultiple,
      positiveRoi: row.positiveRoi,
      topUpProjection: row.topUpProjection,
      entryCount: row.entryCount,
    })),
  };
}

async function readMultiDeviceSyncState(nowMs) {
  const sync = await cloudSync.getStatus();
  if (!sync.connected || !networkPolicy().cloud ||
      !sync.devices.some((device) => device?.id && device.id !== sync.deviceId)) {
    return null;
  }
  const summary = await readMonth.allDevicesSummary(cloudSync.readCombinedLeague, nowMs);
  if (!summary) return null;
  return { sync, summary };
}

async function buildPaybackPayload(subscriptions, inferredEntries, rates, nowMs, precomputed = null) {
  const balancesByProvider = paybackBalances(latest.providers);
  const localScan = precomputed?.localScan ?? (await readLocalMonth(nowMs));
  const localRaw = computePaybackSummary({
    subscriptions,
    usageByProviderUsd: localScan.rolling30dUsageByProviderUsd,
    balancesByProvider,
    rates,
    now: nowMs,
    scope: "rolling_30d",
    windowFrom: localScan.rolling30dWindowFrom,
    windowTo: localScan.rolling30dWindowTo,
  });
  const localPayload = formatPaybackObject(localRaw, {
    scope: "local_rolling_30d",
    windowFrom: localRaw.windowFrom,
    windowTo: localRaw.windowTo,
    incompleteProviders: localScan.rolling30dIncompleteProviders,
    inferredEntries,
    includesCloudDevices: false,
    deviceCount: 1,
  });

  const multi = precomputed !== null
    ? precomputed.multi
    : await readMultiDeviceSyncState(nowMs).catch(() => null);
  if (!multi) return localPayload;

  const { sync, summary } = multi;
  const combinedRaw = computePaybackSummary({
    subscriptions,
    usageByProviderUsd: summary.rolling30d.usageByProviderUsd,
    balancesByProvider,
    rates,
    now: nowMs,
    scope: "rolling_30d",
    windowFrom: summary.rolling30d.windowFrom,
    windowTo: summary.rolling30d.windowTo,
  });
  return {
    ...formatPaybackObject(combinedRaw, {
      scope: "all_devices_rolling_30d",
      windowFrom: combinedRaw.windowFrom,
      windowTo: combinedRaw.windowTo,
      incompleteProviders: summary.rolling30d.incompleteProviders,
      inferredEntries,
      includesCloudDevices: true,
      deviceCount: sync.devices.length,
    }),
    local: localPayload,
  };
}

// What this computer and the other signed-in ones used together, in UTC days
// like every synced row. Local-only figures stay available beside it so users
// can compare their whole synced account against this Mac alone.
function formatAllDevicesPayload(multi, currency, rates) {
  if (!multi) return null;
  const { sync, summary } = multi;
  const period = ({ totalTokens, costUsd, unpriced }) => ({
    totalTokens,
    apiEquivalentUsd: costUsd,
    apiEquivalentDisplay: formatCurrency(costUsd, currency, rates),
    // Some of these tokens have no public price: the value is a lower bound.
    unpriced,
  });
  const detailedPeriod = ({ totalTokens, costUsd, grossCacheSavingsUsd, netCacheSavingsUsd, cacheHitRate, unpriced }) => {
    // None of it has a known price: unknown, not zero.
    const unknown = unpriced && !(costUsd > 0);
    return {
      totalTokens,
      apiEquivalentUsd: costUsd,
      apiEquivalentDisplay: unknown ? "—" : formatCurrency(costUsd, currency, rates),
      grossCacheSavingsUsd: grossCacheSavingsUsd ?? 0,
      netCacheSavingsUsd: netCacheSavingsUsd ?? 0,
      netCacheSavingsDisplay: unknown ? "—" : formatCurrency(netCacheSavingsUsd ?? 0, currency, rates),
      cacheHitRate: cacheHitRate ?? null,
      unpriced,
    };
  };
  return {
    utcDate: summary.date,
    deviceCount: sync.devices.length,
    today: detailedPeriod(summary.today),
    weekly: detailedPeriod(summary.weekly),
    month: period(summary.month),
    rolling30d: {
      ...period(summary.rolling30d),
      windowFrom: summary.rolling30d.windowFrom,
      windowTo: summary.rolling30d.windowTo,
    },
    activeSources: summary.activeSources,
    partial: summary.partial,
    paused: sync.paused,
    // Tools whose tokens the other computers count but do not send, or that
    // this sync service does not take yet: only this computer's are in here.
    notSynced: Object.keys(boardSources).filter((id) => !sync.syncedSources.includes(id)).map((id) => boardSources[id]).sort(),
    lastSyncAt: sync.lastSyncAt,
  };
}

function stripProto(key, value) {
  return key === "__proto__" || key === "constructor" || key === "prototype" ? undefined : value;
}

// For what only the app may change, so it asks for the key as well.
async function readBoundedJsonRequestBody(request, maxBytes) {
  const declaredLength = request.headers["content-length"];
  if (declaredLength !== undefined) {
    const length = Number(declaredLength);
    if (!Number.isFinite(length) || length < 0 || length > maxBytes) {
      const err = new Error("Payload too large");
      err.status = 413;
      err.code = "payload_too_large";
      throw err;
    }
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      const err = new Error("Payload too large");
      err.status = 413;
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(buf);
  }
  const bytes = Buffer.concat(chunks);
  const refused = await keyRefusal(request, bytes);
  if (refused) throw Object.assign(new Error(), refused);
  try {
    return JSON.parse(bytes.toString("utf8"), stripProto);
  } catch {
    const err = new Error("Request body must be valid JSON.");
    err.status = 400;
    err.code = "invalid_json";
    throw err;
  }
}

async function buildCostResponse({ currencyParam, allowNetwork, nowMs }) {
  const currency = normalizeCurrencyCode(currencyParam || "USD", "USD");
  const fx = await getExchangeRates({ allowNetwork, now: nowMs });
  const rate = fx.rates[currency] ?? FLOOR_RATES[currency] ?? 1;
  const currencySymbol = CURRENCY_META[currency]?.symbol ?? "$";
  const cost = summarizeProvidersCost(latest.providers, { now: nowMs });

  let manualLedger = { version: 1, entries: [] };
  try {
    manualLedger = await readSubscriptions();
  } catch {
    // Keep /api/cost resilient if subscriptions.json is temporarily malformed.
  }

  const inferredEntries = inferSubscriptionsFromProviders(latest.providers, {
    manualEntries: manualLedger.entries,
    now: nowMs,
  });
  const effectiveSubscriptions = {
    version: manualLedger.version ?? 1,
    entries: [...manualLedger.entries, ...inferredEntries],
  };

  const formatPeriod = (period, models = period?.models) => {
    // Tokens without a known price are not worth zero; their value is unknown.
    const unknown = models?.length > 0 && models.every((model) => !model.resolved);
    const apiEquivalentUsd = period?.costUsd ?? 0;
    const grossCacheSavingsUsd = period?.grossCacheSavingsUsd ?? 0;
    const netCacheSavingsUsd = period?.netCacheSavingsUsd ?? 0;
    return {
      apiEquivalentUsd,
      apiEquivalentDisplay: unknown ? "—" : formatCurrency(apiEquivalentUsd, currency, fx.rates),
      grossCacheSavingsUsd,
      netCacheSavingsUsd,
      netCacheSavingsDisplay: unknown ? "—" : formatCurrency(netCacheSavingsUsd, currency, fx.rates),
      cacheHitRate: period?.cacheHitRate ?? null,
      totalTokens: period?.totalTokens ?? 0,
    };
  };

  const localScan = await readLocalMonth(nowMs);
  const multi = await readMultiDeviceSyncState(nowMs).catch(() => null);
  const payback = await buildPaybackPayload(
    effectiveSubscriptions, inferredEntries, fx.rates, nowMs, { localScan, multi },
  );
  const allDevices = formatAllDevicesPayload(multi, currency, fx.rates);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    currency,
    currencySymbol,
    rate,
    ratesSource: fx.source,
    supportedCurrencies: [...SUPPORTED_CURRENCIES],
    today: formatPeriod(cost.totals.today, cost.models.today),
    weekly: formatPeriod(cost.totals.weekly, cost.models.weekly),
    providers: cost.providers.map((entry) => {
      const today = formatPeriod(entry.today);
      const weekly = formatPeriod(entry.weekly);
      return {
        id: entry.id,
        name: entry.name,
        today,
        weekly,
        todayUsd: today.apiEquivalentUsd,
        weeklyUsd: weekly.apiEquivalentUsd,
        todayCacheSavingsUsd: today.netCacheSavingsUsd,
        weeklyCacheSavingsUsd: weekly.netCacheSavingsUsd,
        cacheHitRate: today.cacheHitRate ?? weekly.cacheHitRate,
        unpricedModels: entry.unpricedModels,
      };
    }),
    payback,
    allDevices,
    burnRate: readBurnRatePayload(nowMs),
  };
}

function currentCards(local, prefs) {
  return accountCards(
    local,
    cloudRead.providers.filter(provider => {
      const { base, key } = splitAccountId(provider.id);
      if (sourceConfiguration(base, prefs, process.env).mode === "off") return false;
      // A hosted fallback arriving first must not impersonate the still
      // pending local account. Separate remote slots never compete for it.
      return !firstRound || key || prefs?.sources?.[base]?.separateAccounts || !awaitingLocalReading(base);
    }),
    prefs,
  );
}

function publish() {
  // A source that lands while the settings cannot be read is not shown.
  if (!desktop) return;
  const collected = currentCards(shownLocalProviders(), desktop);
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
  const nowMs = generatedAt.getTime();
  updateBurnRateFromProviders(providers, nowMs);
  const costTotals = summarizeProvidersCost(providers, { now: nowMs }).totals;
  const burnRate = readBurnRatePayload(nowMs);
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
      historyDays: history?.retentionDays ?? null,
      ...(Object.keys(cloud).length ? { cloud } : {}),
    },
    providers,
    costSummary: {
      todayUsd: costTotals.today.costUsd,
      weeklyUsd: costTotals.weekly.costUsd,
      todayNetCacheSavingsUsd: costTotals.today.netCacheSavingsUsd ?? 0,
      weeklyNetCacheSavingsUsd: costTotals.weekly.netCacheSavingsUsd ?? 0,
      todayCacheHitRate: costTotals.today.cacheHitRate,
      weeklyCacheHitRate: costTotals.weekly.cacheHitRate,
    },
    burnRate,
  };
}

// The settings plus what the tools' own installers and sign-ins left in their
// usual places. With vendor queries off there is nothing to look for.
const sourceEnvironment = async () => networkPolicy().vendors ? withDiscovered(process.env) : process.env;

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
    const destination = await loadPrivateEnvironment();
    push = networkPolicy().cloud ? destination : null;
    try {
      const next = await readDesktopPreferences();
      if (!isDeepStrictEqual(desktop?.sources, next.sources)) readMonth.clearOverview();
      desktop = next;
    } catch (error) {
      // Nothing is read without the settings. The cards stay as they were,
      // and the snapshot says what has happened: every client reads it, and
      // none reads the log.
      desktop = null;
      readMonth.clearOverview();
      if (latest.collector.message !== error.message) console.warn(error.message);
      latest = {
        ...latest,
        generatedAt: new Date().toISOString(),
        collector: { ...latest.collector, state: "error", message: error.message },
      };
      return latest;
    }
    await cloudRead.run(process.env, { force: forceLocal, background: true });
    let published = false;
    const round = collectLocalProviders(await sourceEnvironment(), {
      previewQuota: firstRound,
      passiveOnly: !networkPolicy().vendors,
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
    // The three-second publication deadline does not end the first scan.
    if (firstRound) void settled.then(() => { firstRound = false; });
    // Arm the first sync after local collection, including menu-bar-only
    // launches. Sync, circles and the cost tile share the same month reader.
    const settings = desktop;
    void settled.then((ok) => {
      if (!ok || desktop !== settings || stopping) return;
      cloudSync.startAutoSync();
      if (readMonth.requested() && networkPolicy().cloud) {
        void readLocalMonth(Date.now()).catch(() => {});
      }
    });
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
  "/api/claude-line": "GET, HEAD, POST",
  "/api/widget": "GET, HEAD",
  "/api/refresh": "POST",
  "/api/cost": "GET, HEAD",
  "/api/subscriptions": "GET, HEAD, POST",
  "/api/export": "GET, HEAD",
};

const DESKTOP_ONLY_ROUTES = new Set(["/api/sources", "/api/claude-line", "/api/resets"]);

// Only programs on this computer are served, also when USAGE_HUB_HOST binds a
// wider address. The Host rule does not see to that: a caller on the network
// can send whatever Host it likes.
const LOCAL_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// Project remote cards only at the local display boundary. Never save, price,
// export or re-upload those observations as readings from this machine.
async function displaySnapshot(prefs = desktop) {
  let snapshot = latest;
  if (prefs && (firstRound || cloudRead.initializing)) {
    const card = firstRound && pendingCodexQuota(prefs);
    // Keep a completed account visible between its log preview and the
    // first publish, even when another adapter is still waiting for I/O.
    // Project only into this response. No history, cost, alerts or uploads.
    const local = firstRound && !latest.generatedAt ? shownLocalProviders() : [];
    const pending = card ? [card, ...local] : local;
    const preview = !latest.generatedAt ? currentCards(pending, prefs)
      : accountCards(pending, [], prefs).filter(p => !latest.providers.some(q => q.id === p.id));
    snapshot = {
      ...latest,
      collector: { ...latest.collector, initializing: true },
      ...(preview.length ? { providers: [...withGauges(preview), ...latest.providers] } : {}),
    };
  }
  if (!prefs) return snapshot;
  // Taken together with the cards above: a source that answers while the other
  // devices are read below is in neither, and its card would be gone.
  const first = firstReadings(prefs);
  if (networkPolicy().cloud) {
    const local = fleetStore.withAgentQuotas(snapshot.providers, Date.now(), prefs);
    const providers = await cloudSync.withRemoteQuotas(local, Date.now(), prefs);
    if (networkPolicy().cloud) snapshot = { ...snapshot, providers };
  }
  // Last, so that a card still to come never stands in the way of a reading.
  const awaited = first.filter(({ id }) => !snapshot.providers.some(card => splitAccountId(card.id).base === id));
  return awaited.length ? { ...snapshot, providers: [...snapshot.providers, ...awaited] } : snapshot;
}

const server = createServer(async (request, response) => {
  const origin = request.headers.origin || "";
  if (!LOCAL_PEERS.has(request.socket.remoteAddress) || !allowedHostHeader(request.headers.host)) {
    sendJson(response, 403, { error: "host_not_allowed" }, origin);
    return;
  }

  if (await handleCloudSyncRequest(request, response, {
    client: cloudSync,
    allowedOrigins: ALLOWED_BROWSER_ORIGINS,
  })) {
    return;
  }

  if (await handleOutboundInspectorRequest(request, response, {
    env: process.env,
    getCloudSyncStatus: () => cloudSync.getStatus(),
    // Read as an upload would, in every network mode: the preview is what a
    // person looks at before allowing one. Nothing of it leaves here.
    readOverviewRows: async (settings, env, now) => {
      if (desktop) await readLocalMonth(now);
      return readMonth.syncRows(settings, env, now);
    },
    allowedOrigins: ALLOWED_BROWSER_ORIGINS,
  })) {
    return;
  }

  if (await handleFleetHubRequest(request, response, {
    store: fleetStore,
    secret: networkPolicy().cloud ? process.env.USAGE_HUB_FLEET_SECRET?.trim() || null : null,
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
      await serveLeague(request, response, url, {
        combined: cloudSync.readCombinedLeague,
        // Circles have keys of their own. A computer that was signed out from
        // another one sends them nothing either, until it signs in again.
        overview: async () => (await cloudSync.getStatus().catch(() => null))?.signedOut ? null
          : readMonth.combinedOverview(cloudSync.readCombinedLeague),
      });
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
      const shown = await displaySnapshot(desktopPrefs);
      const visible = shown.providers.filter((provider) => {
        const base = splitAccountId(provider.id).base;
        if (sources && typeof sources === "object" && Object.hasOwn(sources, base) && sources[base]?.mode === "off") {
          return false;
        }
        return sourceConfiguration(base, desktopPrefs, process.env).mode !== "off";
      });
      sendJson(response, 200, widgetSnapshot({ ...shown, providers: visible }, desktopPrefs.widgetEnabled, Date.now(), desktopPrefs.language, desktopPrefs.widgetHidden), origin);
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
      sendJson(response, 200, await displaySnapshot(), origin);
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
      const desktop = await readDesktopPreferences();
      const found = await sourceEnvironment();
      sendJson(response, 200, {
        version: HUB_VERSION,
        sources: await describeSources(desktop, found, networkPolicy().vendors
          ? { updates: toolUpdates, inUse: (id) => isCollected(id, desktop, found) }
          : { ask: async () => "" }),
        claudeLines: await claudeLines(desktop, found, { collected: isCollected("claude", desktop, found) }),
      }, origin);
      return;
    }
    if (method === "GET" && url.pathname === "/api/claude-line") {
      if (isDesktopOnlyViolation(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const desktop = await readDesktopPreferences();
      sendJson(response, 200, await claudeLines(desktop, process.env, { collected: isCollected("claude", desktop) }), origin);
      return;
    }
    if (method === "POST" && url.pathname === "/api/claude-line") {
      // Changes the user's Claude Code settings, so only the app gets here,
      // never a page.
      if (isDesktopOnlyViolation(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      let wanted;
      try {
        wanted = await readBoundedJsonRequestBody(request, MAX_REFRESH_BODY_BYTES);
      } catch (err) {
        // With a state, like every answer here, or the app cannot say why.
        sendJson(response, err.status || 400, { error: err.code || "bad_request", message: err.message, state: "refused" }, origin, { Connection: "close" });
        return;
      }
      const desktop = await readDesktopPreferences();
      if (wanted?.byItself === true) {
        sendJson(response, 200, await turnOnByItself(desktop, process.env, { collected: isCollected("claude", desktop) }), origin);
        return;
      }
      const card = claudeCards(desktop, process.env).get(wanted?.card);
      if (!card || typeof wanted.on !== "boolean" || (wanted.on && !card.used)) {
        sendJson(response, 400, { error: "bad_request" }, origin);
        return;
      }
      sendJson(response, 200, await (wanted.on ? turnOn : turnOff)(card.env), origin);
      return;
    }
    if (method === "GET" && url.pathname === "/api/history") {
      const now = new Date();
      const includeCloud = url.searchParams.get("includeCloud") === "1";
      if (includeCloud && isDesktopOnlyViolation(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const displayPoints = includeCloud && desktop && networkPolicy().cloud
        ? await cloudSync.remoteHistoryPoints(latest.providers, now.getTime(), desktop) : [];
      const result = history
        ? history.queryHistory({
            hours: url.searchParams.get("hours"),
            range: url.searchParams.get("range"),
            since: url.searchParams.get("since"),
            provider: url.searchParams.get("provider"),
            displayPoints: displayPoints.length && networkPolicy().cloud ? displayPoints : [],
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
    if (method === "GET" && url.pathname === "/api/cost") {
      if (!allowedBrowserOrigin(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const payload = await buildCostResponse({
        currencyParam: url.searchParams.get("currency"),
        allowNetwork: networkPolicy().feeds && url.searchParams.get("live") === "1",
        nowMs: Date.now(),
      });
      sendJson(response, 200, payload, origin);
      return;
    }
    if (url.pathname === "/api/subscriptions" && (method === "GET" || method === "POST")) {
      if (!allowedBrowserOrigin(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const nowMs = Date.now();
      const fx = await getExchangeRates({ allowNetwork: false, now: nowMs });
      if (method === "GET") {
        const manualLedger = await readSubscriptions();
        const inferredEntries = inferSubscriptionsFromProviders(latest.providers, {
          manualEntries: manualLedger.entries,
          now: nowMs,
        });
        const effectiveEntries = [...manualLedger.entries, ...inferredEntries];
        const payback = await buildPaybackPayload(
          { version: manualLedger.version ?? 1, entries: effectiveEntries }, inferredEntries, fx.rates, nowMs,
        );
        sendJson(
          response,
          200,
          {
            ...manualLedger,
            inferredEntries,
            effectiveEntries,
            catalogPresets: OFFICIAL_PLAN_PRESETS,
            payback,
          },
          origin,
        );
        return;
      }
      let parsedBody;
      try {
        parsedBody = await readBoundedJsonRequestBody(request, MAX_REFRESH_BODY_BYTES);
      } catch (err) {
        sendJson(
          response,
          err.status || 400,
          // For plan costs every app shows `error`, not `message`.
          { error: err.code?.startsWith("local_key") ? err.message : err.code || "bad_request", message: err.message },
          origin,
          err.status === 413 ? { Connection: "close" } : {},
        );
        return;
      }
      let saved;
      try {
        saved = await saveSubscriptions(stripAutoInferredEntries(parsedBody));
      } catch (err) {
        sendJson(
          response,
          400,
          { error: "invalid_subscriptions", message: err?.message || "Invalid subscriptions payload" },
          origin,
        );
        return;
      }
      const inferredEntries = inferSubscriptionsFromProviders(latest.providers, {
        manualEntries: saved.entries,
        now: nowMs,
      });
      const effectiveEntries = [...saved.entries, ...inferredEntries];
      const payback = await buildPaybackPayload(
        { version: saved.version ?? 1, entries: effectiveEntries }, inferredEntries, fx.rates, nowMs,
      );
      sendJson(
        response,
        200,
        {
          ok: true,
          ...saved,
          inferredEntries,
          effectiveEntries,
          catalogPresets: OFFICIAL_PLAN_PRESETS,
          payback,
        },
        origin,
      );
      return;
    }
    if (method === "GET" && url.pathname === "/api/export") {
      if (!allowedBrowserOrigin(request)) {
        sendJson(response, 403, { error: "origin_not_allowed" }, origin);
        return;
      }
      const format = (url.searchParams.get("format") || "json").trim().toLowerCase();
      const nowMs = Date.now();
      const costSummary = summarizeProvidersCost(latest.providers, { now: nowMs });
      const { historyPoints } = await readLocalMonth(nowMs);
      const bundle = buildExportFromCollector({
        providers: latest.providers,
        historyPoints,
        costSummary,
        version: HUB_VERSION,
        now: nowMs,
      });
      const baseHeaders = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...corsHeaders(origin),
      };
      if (format === "json") {
        response.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${EXPORT_FILES.JSON}"`,
        });
        response.end(request.method === "HEAD" ? undefined : bundle.files[EXPORT_FILES.JSON]);
        return;
      }
      if (format === "snapshot-csv") {
        response.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${EXPORT_FILES.SNAPSHOT_CSV}"`,
        });
        response.end(request.method === "HEAD" ? undefined : bundle.files[EXPORT_FILES.SNAPSHOT_CSV]);
        return;
      }
      if (format === "daily-csv") {
        const csv = bundle.files[EXPORT_FILES.DAILY_CSV] ?? `${UTF8_BOM}date,tool,tokens,cost_usd\r\n`;
        response.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${EXPORT_FILES.DAILY_CSV}"`,
        });
        response.end(request.method === "HEAD" ? undefined : csv);
        return;
      }
      if (format === "daily-models-csv") {
        const csv =
          bundle.files[EXPORT_FILES.DAILY_MODELS_CSV] ??
          `${UTF8_BOM}date,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,unclassified_tokens,total_tokens,cost_usd\r\n`;
        response.writeHead(200, {
          ...baseHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${EXPORT_FILES.DAILY_MODELS_CSV}"`,
        });
        response.end(request.method === "HEAD" ? undefined : csv);
        return;
      }
      if (format === "bundle") {
        sendJson(
          response,
          200,
          {
            generatedAt: bundle.payload.generatedAt,
            signature: bundle.signature,
            files: bundle.files,
          },
          origin,
        );
        return;
      }
      sendJson(
        response,
        400,
        {
          error: "invalid_format",
          message: "Supported export formats: json, snapshot-csv, daily-csv, daily-models-csv, bundle.",
        },
        origin,
      );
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
      await refresh({ forceLocal: true });
      sendJson(response, 200, await displaySnapshot(), origin, extraHeaders);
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

// There before the first request, so that the app finds it.
if (!await localKey()) {
  console.warn("Cannot read or save ~/.usage-hub/local-key. Until that works, the app cannot change the sync, the plan costs or the line in Claude Code's settings.");
}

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
let snapshotUploads = new AbortController();
function reconcilePolicy() {
  const policy = networkPolicy();
  if (policy.feeds) tokScale.start();
  else tokScale.stop();
  if (!policy.cloud) {
    readMonth.clearOverview();
    snapshotUploads.abort();
    snapshotUploads = new AbortController();
    cloudRead.clear();
    push = null;
    void cloudSync.pause().catch(() => console.warn("Could not persist sync preferences"));
  } else {
    void cloudSync.resume().catch(() => console.warn("Could not restore sync preferences"));
  }
}

server.listen(PORT, HOST, () => {
  collectorLock = acquireCollectorLock({ role: "desktop" });
  if (!collectorLock.acquired) {
    console.error(collectorLock.message);
    process.exit(1);
  }
  history = createHistoryStore();
  reconcilePolicy();
  watchFile(policyFile(), { persistent: false, interval: 300 }, () => {
    reconcilePolicy();
    void refreshQuietly();
  });
  // Manual reads retain only when requested. Background scans require an
  // independent, explicit opt-in, including on upgraded installations.
  if (process.env.USAGE_HUB_LEAGUE_RETAIN === "1") {
    leagueCheckpoint = scheduleLeagueHistoryCheckpoint({ scan, env: process.env });
  }
  // The address really bound: a name such as "localhost" can mean ::1 alone,
  // where neither the web dashboard nor the macOS app looks.
  const { address, family } = server.address();
  console.log(`BurnRings collector: http://${family === "IPv6" ? `[${address}]` : address}:${PORT}`);
  // `burnrings` shows its address only once this collector holds its port.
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
  void cloudSync.refresh().catch(() => {});
});

// The menu bar app passes its own pid. If the app is killed without the
// chance to stop this process, the collector is re-parented; stop then, so a
// later launch starts current code instead of adopting a stale collector.
// When launched with an IPC channel (e.g. by `burnrings`), disconnect fires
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
    stopScans();
    history?.close();
    collectorLock?.release();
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
  unwatchFile(policyFile());
  tokScale.stop();
  leagueCheckpoint?.stop();
  cloudSync.stopAutoSync();
  wakes.stop();
  clearInterval(interval);
  if (ownerInterval) clearInterval(ownerInterval);
  // A scan under way has nobody left to answer.
  stopScans();
  // Keep ownership of this home while the CLIs we started flush and exit.
  // A duplicate signal or the existing deadline can still force shutdown.
  const stopped = stopProviderTools();
  server.close(() => { void stopped.then(exit, exit); });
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
