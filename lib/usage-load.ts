/**
 * Fetching the usage snapshot and its history, apart from React so it can be
 * tested: what was asked, what came back, and why a load failed.
 */
import type { HistoryPoint, UsagePayload } from "./usage-types";

// The collector's default port. When USAGE_HUB_PORT moves the collector,
// dashboard-server injects <meta name="usage-hub-collector-port"> so the
// browser follows it automatically.
export const DEFAULT_COLLECTOR_PORT = 4317;
export const LOCAL_COLLECTOR = `http://127.0.0.1:${DEFAULT_COLLECTOR_PORT}`;

export function parseCollectorPort(raw: string | null | undefined): number {
  if (typeof raw !== "string") return DEFAULT_COLLECTOR_PORT;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return DEFAULT_COLLECTOR_PORT;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? port
    : DEFAULT_COLLECTOR_PORT;
}

/**
 * Reads the local collector port from `<meta name="usage-hub-collector-port">`,
 * validating `1..65535` and falling back to `4317`.
 */
export function getLocalCollectorPort(): number {
  if (
    typeof document === "undefined" ||
    typeof document.querySelector !== "function"
  ) {
    return DEFAULT_COLLECTOR_PORT;
  }
  try {
    const meta = document.querySelector(
      'meta[name="usage-hub-collector-port"]',
    ) as { getAttribute?: (name: string) => string | null; content?: unknown } | null;
    if (!meta) return DEFAULT_COLLECTOR_PORT;
    const raw =
      typeof meta.getAttribute === "function"
        ? meta.getAttribute("content")
        : typeof meta.content === "string"
          ? meta.content
          : null;
    return parseCollectorPort(raw);
  } catch {
    return DEFAULT_COLLECTOR_PORT;
  }
}

/** Loopback collector origin, preserving `localhost` when requested (League). */
export function getLocalCollectorUrl(hostname?: string): string {
  const host = hostname === "localhost" ? "localhost" : "127.0.0.1";
  return `http://${host}:${getLocalCollectorPort()}`;
}

const READ_TIMEOUT_MS = 15_000;
// A forced round waits for every vendor's command line to answer.
const REFRESH_TIMEOUT_MS = 60_000;

export const REFRESH_SECONDS = 60;
// The collector may not be up yet when the page opens, and it answers before
// its first round of reads is done, with an empty list. A hosted copy may be
// open before the first upload. Look again soon rather than leave the page
// blank until the next poll, but not for ever.
const STARTING_RETRY_MS = 2_000;
const STARTING_RETRIES = 30;
// A collector that stopped answering is usually back within seconds: it was
// restarted or updated. Asking it costs nothing; a hosted copy keeps its pace.
const FAILED_RETRY_MS = 10_000;

/** How long after a finished load the next automatic one is due. */
export function nextPollDelay({
  waiting,
  emptyLoads,
  failed,
  local,
}: {
  /** No finished round of readings is held. */
  waiting: boolean;
  /** Loads in a row that brought none. */
  emptyLoads: number;
  failed: boolean;
  local: boolean;
}) {
  if (waiting && emptyLoads <= STARTING_RETRIES) return STARTING_RETRY_MS;
  if (failed && local) return FAILED_RETRY_MS;
  return REFRESH_SECONDS * 1000;
}

export const HISTORY_HOURS = 168;
// History rows land on five-minute steps, so asking more often brings nothing
// new. On the hosted copy every row read counts against the database's daily
// allowance.
export const HISTORY_REFRESH_MS = 5 * 60_000;
// A reading can be stored a little after a later one from another source;
// asking again from slightly before the newest point picks it up.
const HISTORY_OVERLAP_MS = 10 * 60_000;

export type LoadFailure =
  /** Nothing answered. */
  | { kind: "unreachable" }
  /** A collector is running but refuses this page's address. */
  | { kind: "origin" }
  | { kind: "timeout" }
  /** An HTTP error; `code` is the hosted API's own word for it. */
  | { kind: "status"; status: number; code?: string }
  /** An answer that is not a usage snapshot. */
  | { kind: "format" }
  /** The collector answers and has stopped reading its sources. */
  | { kind: "stopped"; message: string };

export type UsageAnswer =
  | { payload: UsagePayload }
  | { failure: LoadFailure }
  /** The hosted copy wants a view code first. */
  | { locked: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWindow(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    (value.usedPercent === null ||
      value.usedPercent === undefined ||
      (typeof value.usedPercent === "number" &&
        Number.isFinite(value.usedPercent)))
  );
}

function isUsageDetail(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.label === "string" &&
    typeof value.value === "string"
  );
}

const hasModels = (usage: unknown) =>
  isRecord(usage) &&
  Array.isArray(usage.models) &&
  usage.models.every(
    (model) =>
      isRecord(model) &&
      typeof model.id === "string" &&
      typeof model.label === "string",
  );

function isAmount(
  value: unknown,
  amount: string,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value[amount] === "number" &&
    Number.isFinite(value[amount]) &&
    typeof value.unit === "string"
  );
}

// The fields the page reads without asking first. A card that lacks one would
// take the whole page down, so it is left out instead.
function isCard(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    Array.isArray(value.windows) &&
    value.windows.every(isWindow) &&
    (value.balance == null ||
      (isAmount(value.balance, "value") &&
        typeof value.balance.label === "string")) &&
    (value.spend == null || isAmount(value.spend, "amount")) &&
    (value.tokenUsage == null || hasModels(value.tokenUsage)) &&
    (value.tokenEstimates === undefined ||
      (Array.isArray(value.tokenEstimates) &&
        value.tokenEstimates.every(hasModels))) &&
    (value.usageDetails === undefined ||
      (Array.isArray(value.usageDetails) &&
        value.usageDetails.every(isUsageDetail))) &&
    (value.readings === undefined ||
      (Array.isArray(value.readings) &&
        value.readings.every(
          (reading) =>
            isRecord(reading) &&
            Array.isArray(reading.windows) &&
            reading.windows.every(isWindow) &&
            Array.isArray(reading.details) &&
            reading.details.every(isUsageDetail),
        )))
  );
}

/**
 * The snapshot in an answer, or null when the answer is something else: port
 * 4317 is also where other programs listen, and they answer in JSON too.
 */
export function readUsagePayload(value: unknown): UsagePayload | null {
  if (
    !isRecord(value) ||
    !isRecord(value.collector) ||
    !Array.isArray(value.providers)
  ) {
    return null;
  }
  const providers = value.providers.filter(isCard);
  // Cards, and not one of them readable: that is not this collector either.
  if (value.providers.length && !providers.length) return null;
  return { ...value, providers } as unknown as UsagePayload;
}

/**
 * A collector that cannot read its settings reads no source either. It still
 * answers, with the last cards and the reason.
 */
export function stoppedCollector({ collector }: UsagePayload): LoadFailure | null {
  return collector.state === "error"
    ? { kind: "stopped", message: collector.message ?? "Its terminal output says why." }
    : null;
}

// What the trend bars and the reset estimates read from a point.
function isPoint(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.providerId === "string" &&
    typeof value.windowId === "string" &&
    (value.usedPercent === null ||
      (typeof value.usedPercent === "number" &&
        Number.isFinite(value.usedPercent))) &&
    typeof value.capturedAt === "string" &&
    Number.isFinite(Date.parse(value.capturedAt))
  );
}

function isTimeout(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "TimeoutError"
  );
}

// Older kiosk browsers (for example Safari < 17.4 on wall-mounted iPads) lack
// AbortSignal.any / AbortSignal.timeout. Compose a bounded signal with cleanup
// so a request never throws synchronously before fetch runs.
function createRequestSignal(
  timeoutMs: number,
  parent?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const hasTimeout =
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function";
  const hasAny =
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.any === "function";
  if (hasTimeout && (!parent || hasAny)) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return {
      signal: parent ? AbortSignal.any([parent, timeoutSignal]) : timeoutSignal,
      cleanup: () => {},
    };
  }
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parent?.reason);
  };
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    const reason =
      typeof DOMException === "function"
        ? new DOMException("The operation timed out.", "TimeoutError")
        : Object.assign(new Error("The operation timed out."), {
            name: "TimeoutError",
          });
    controller.abort(reason);
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * One read of the snapshot. `refresh` asks the local collector for a new round
 * first; the hosted copy has nothing to refresh, so there it is a plain read.
 */
export async function requestUsage({
  apiBase,
  refresh,
  signal,
}: {
  apiBase: string;
  refresh: boolean;
  signal: AbortSignal;
}): Promise<UsageAnswer> {
  const local = apiBase.length > 0;
  const forced = refresh && local;
  const requestSignal = createRequestSignal(
    forced ? REFRESH_TIMEOUT_MS : READ_TIMEOUT_MS,
    signal,
  );
  let response: Response;
  try {
    response = await fetch(`${apiBase}/api/${forced ? "refresh" : "usage"}`, {
      method: forced ? "POST" : "GET",
      cache: "no-store",
      signal: requestSignal.signal,
    });
  } catch (error) {
    requestSignal.cleanup();
    if (isTimeout(error)) return { failure: { kind: "timeout" } };
    if (!local || signal.aborted) return { failure: { kind: "unreachable" } };
    // A collector that does not allow this page's origin looks like no
    // collector at all to a normal request. An opaque one still gets through.
    const probeSignal = createRequestSignal(READ_TIMEOUT_MS, signal);
    let listening = false;
    try {
      await fetch(`${apiBase}/healthz`, {
        mode: "no-cors",
        cache: "no-store",
        signal: probeSignal.signal,
      });
      listening = true;
    } catch {
      listening = false;
    } finally {
      probeSignal.cleanup();
    }
    return { failure: { kind: listening ? "origin" : "unreachable" } };
  }
  try {
    if (response.status === 401 && !local) return { locked: true };
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      if (isTimeout(error)) return { failure: { kind: "timeout" } };
      body = null;
    }
    if (!response.ok) {
      const code =
        isRecord(body) && typeof body.error === "string" ? body.error : undefined;
      return { failure: { kind: "status", status: response.status, code } };
    }
    const payload = readUsagePayload(body);
    return payload ? { payload } : { failure: { kind: "format" } };
  } finally {
    requestSignal.cleanup();
  }
}

/**
 * True when the hosted copy says this browser holds no session. Any other
 * answer, or none, leaves it to the data routes to say what is wrong.
 */
export async function isSignedOut(signal?: AbortSignal) {
  const requestSignal = createRequestSignal(READ_TIMEOUT_MS, signal);
  try {
    const response = await fetch("/api/session", {
      cache: "no-store",
      signal: requestSignal.signal,
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return isRecord(body) && body.authenticated === false;
  } catch {
    return false;
  } finally {
    requestSignal.cleanup();
  }
}

/**
 * History since the newest point already held, or the whole period the first
 * time. Null when the request fails: history only feeds the trend bars and the
 * reset estimates. A hosted 401 must also lock the usage view.
 */
export async function requestHistory({
  apiBase,
  known,
  signal,
}: {
  apiBase: string;
  known: HistoryPoint[];
  signal: AbortSignal;
}): Promise<{ points: HistoryPoint[]; truncated: boolean } | { locked: true } | null> {
  const newest = known.at(-1);
  const query = new URLSearchParams({ hours: String(HISTORY_HOURS) });
  const newestMs = newest ? Date.parse(newest.capturedAt) : NaN;
  if (Number.isFinite(newestMs)) {
    query.set("since", new Date(newestMs - HISTORY_OVERLAP_MS).toISOString());
  }
  const requestSignal = createRequestSignal(READ_TIMEOUT_MS, signal);
  try {
    const response = await fetch(`${apiBase}/api/history?${query}`, {
      cache: "no-store",
      signal: requestSignal.signal,
    });
    if (!apiBase && response.status === 401) return { locked: true };
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.points)) return null;
    return {
      points: mergeHistory(
        known,
        body.points.filter(isPoint) as HistoryPoint[],
      ),
      truncated: body.truncated === true,
    };
  } catch {
    return null;
  } finally {
    requestSignal.cleanup();
  }
}

/**
 * Tells the collector to stop its daily download of public standings, the way
 * the League's own pause button does. False when it could not be told, or
 * would not listen.
 */
export async function stopLeagueDownloads() {
  const requestSignal = createRequestSignal(READ_TIMEOUT_MS);
  try {
    const response = await fetch(`${getLocalCollectorUrl()}/league/tokscale/off`, {
      method: "POST",
      cache: "no-store",
      headers: { "X-League-Local": "scan" },
      signal: requestSignal.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    requestSignal.cleanup();
  }
}

/**
 * Puts a later answer after the points already held. The answer replaces
 * everything from its first point on, so it may be the newest few points or,
 * from a collector that does not know `since`, the whole period again.
 */
export function mergeHistory(
  known: HistoryPoint[],
  fresh: HistoryPoint[],
  now = Date.now(),
) {
  const referenceNow = Number.isFinite(now) ? now : Date.now();
  const oldest = referenceNow - HISTORY_HOURS * 3_600_000;
  if (!fresh.length) {
    let pruned = false;
    const retained: HistoryPoint[] = [];
    for (const point of known) {
      const capturedAt = Date.parse(point.capturedAt);
      if (Number.isFinite(capturedAt) && capturedAt >= oldest) {
        retained.push(point);
      } else {
        pruned = true;
      }
    }
    return pruned ? retained : known;
  }
  const datedFresh: { point: HistoryPoint; time: number }[] = [];
  let sorted = true;
  let previousTime = -Infinity;
  for (const point of fresh) {
    const time = Date.parse(point.capturedAt);
    if (!Number.isFinite(time)) continue;
    if (time < previousTime) sorted = false;
    previousTime = time;
    datedFresh.push({ point, time });
  }
  if (!datedFresh.length) return mergeHistory(known, [], referenceNow);
  if (!sorted) datedFresh.sort((left, right) => left.time - right.time);
  const from = datedFresh[0].time;
  return [
    ...known.filter((point) => {
      const capturedAt = Date.parse(point.capturedAt);
      return Number.isFinite(capturedAt) && capturedAt < from && capturedAt >= oldest;
    }),
    ...datedFresh.map(({ point }) => point),
  ];
}

/** What to tell the reader about a failed load, and what to do next. */
export function describeLoadFailure(
  failure: LoadFailure,
  hosted: boolean,
): { title: string; detail: string } {
  if (hosted) {
    if (failure.kind === "status" && failure.code === "waiting_for_first_snapshot") {
      return {
        title: "Waiting for the first upload",
        detail:
          "No collector has pushed a snapshot to this dashboard yet. Cards appear by themselves once one arrives.",
      };
    }
    if (failure.kind === "status" && failure.code === "database_unavailable") {
      return {
        title: "Dashboard database unavailable",
        detail:
          "The dashboard could not read its database. On a Cloudflare free plan the daily read allowance may be used up; it resets at 00:00 UTC.",
      };
    }
    return {
      title: "Dashboard not reachable",
      detail:
        failure.kind === "status"
          ? `The dashboard server answered with an error (HTTP ${failure.status}).`
          : failure.kind === "timeout"
            ? "The dashboard server did not answer in time."
            : failure.kind === "format"
              ? "The dashboard server sent an answer this page cannot read."
              : "Cannot reach the dashboard server. Check this device's connection.",
    };
  }
  const port = getLocalCollectorPort();
  switch (failure.kind) {
    case "unreachable":
      return {
        title: "Collector not connected",
        detail: `Nothing is answering on 127.0.0.1:${port}. Start the collector with npx ai-usage-hub, or open the macOS app.`,
      };
    case "origin":
      return {
        title: "Collector refuses this address",
        detail:
          "A collector is running, but it only answers the dashboard on port 3000 or on its own PORT. Open the address that ai-usage-hub printed.",
      };
    case "timeout":
      return {
        title: "Collector not answering",
        detail:
          "The collector accepted the request and then did not answer in time. The page keeps trying.",
      };
    case "status":
      return {
        title: "Collector error",
        detail: `The collector answered with an error (HTTP ${failure.status}). Its terminal output says why.`,
      };
    case "format":
      return {
        title: "Not the usage collector",
        detail: `Something else is answering on port ${port}. Stop it, then start the collector with npx ai-usage-hub.`,
      };
    case "stopped":
      return { title: "Collector reads no source", detail: failure.message };
  }
}
