/**
 * Fetching the usage snapshot and its history, apart from React so it can be
 * tested: what was asked, what came back, and why a load failed.
 */
import type { HistoryPoint, UsagePayload } from "./usage-types";

// The collector's default port. USAGE_HUB_PORT moves the collector but not the
// page, which always looks here.
export const LOCAL_COLLECTOR = "http://127.0.0.1:4317";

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

const hasModels = (usage: unknown) =>
  isRecord(usage) && Array.isArray(usage.models);

function isWindow(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string"
  );
}

function isAmount(
  value: unknown,
  amount: string,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value[amount] === "number" &&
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
    (value.usageDetails === undefined || Array.isArray(value.usageDetails)) &&
    (value.readings === undefined ||
      (Array.isArray(value.readings) &&
        value.readings.every(
          (reading) =>
            isRecord(reading) &&
            Array.isArray(reading.windows) &&
            reading.windows.every(isWindow) &&
            Array.isArray(reading.details),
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
    (value.usedPercent === null || typeof value.usedPercent === "number") &&
    Number.isFinite(Date.parse(String(value.capturedAt)))
  );
}

function isTimeout(error: unknown) {
  return error instanceof Error && error.name === "TimeoutError";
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
  let response: Response;
  try {
    response = await fetch(`${apiBase}/api/${forced ? "refresh" : "usage"}`, {
      method: forced ? "POST" : "GET",
      cache: "no-store",
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(forced ? REFRESH_TIMEOUT_MS : READ_TIMEOUT_MS),
      ]),
    });
  } catch (error) {
    if (isTimeout(error)) return { failure: { kind: "timeout" } };
    if (!local || signal.aborted) return { failure: { kind: "unreachable" } };
    // A collector that does not allow this page's origin looks like no
    // collector at all to a normal request. An opaque one still gets through.
    const listening = await fetch(`${apiBase}/healthz`, {
      mode: "no-cors",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
    }).then(
      () => true,
      () => false,
    );
    return { failure: { kind: listening ? "origin" : "unreachable" } };
  }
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
}

/**
 * True when the hosted copy says this browser holds no session. Any other
 * answer, or none, leaves it to the data routes to say what is wrong.
 */
export async function isSignedOut(signal?: AbortSignal) {
  try {
    const response = await fetch("/api/session", {
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
        : AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    const body: unknown = await response.json();
    return isRecord(body) && body.authenticated === false;
  } catch {
    return false;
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
  if (newest) {
    query.set(
      "since",
      new Date(Date.parse(newest.capturedAt) - HISTORY_OVERLAP_MS).toISOString(),
    );
  }
  try {
    const response = await fetch(`${apiBase}/api/history?${query}`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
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
  }
}

/**
 * Tells the collector to stop its daily download of public standings, the way
 * the League's own pause button does. False when it could not be told, or
 * would not listen.
 */
export async function stopLeagueDownloads() {
  try {
    const response = await fetch(`${LOCAL_COLLECTOR}/league/tokscale/off`, {
      method: "POST",
      headers: { "X-League-Local": "scan" },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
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
  if (!fresh.length) return known;
  const from = Date.parse(fresh[0].capturedAt);
  const oldest = now - HISTORY_HOURS * 3_600_000;
  return [
    ...known.filter((point) => {
      const capturedAt = Date.parse(point.capturedAt);
      return capturedAt < from && capturedAt >= oldest;
    }),
    ...fresh,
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
  switch (failure.kind) {
    case "unreachable":
      return {
        title: "Collector not connected",
        detail:
          "Nothing is answering on 127.0.0.1:4317. Start the collector with npx ai-usage-hub, or open the macOS app.",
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
        detail:
          "Something else is answering on port 4317. Stop it, then start the collector with npx ai-usage-hub.",
      };
    case "stopped":
      return { title: "Collector reads no source", detail: failure.message };
  }
}
