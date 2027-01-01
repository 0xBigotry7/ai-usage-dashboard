/**
 * Read-only terminal status readout for `burnrings status [--json]`.
 *
 * Queries the running local collector at http://127.0.0.1:<port>/api/usage with
 * a short timeout, computes pace and reset countdowns, and prints either a
 * compact terminal table or clean scripting JSON (never leaks secrets or local
 * filesystem paths).
 */
import {
  DEFAULT_COLLECTOR_PORT,
  validatePort,
} from "./security-headers.mjs";
import { quotaTimestamp } from "../collector/billing-cycle.mjs";
import { redactCloudError } from "../collector/cloud-channel.mjs";
import { withoutLocalDetails } from "../collector/outbound-snapshot.mjs";

export const DEFAULT_STATUS_TIMEOUT_MS = 2_000;

const MAX_USAGE_RESPONSE_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;
const STALE_AFTER_MS = 10 * 60_000;
const CLAUDE_STALE_AFTER_MS = 45 * 60_000;
const CURRENCIES = new Set(["USD", "CNY"]);
const LOCALE = "en-US";

export function collectorNotRunningMessage(port = DEFAULT_COLLECTOR_PORT) {
  const validPort = validatePort(port);
  return `Collector is not running on 127.0.0.1:${validPort}. Run "burnrings" or open the macOS app.`;
}

function sanitizeText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const cleaned = withoutLocalDetails(redactCloudError(new Error(trimmed))).trim();
  return cleaned || null;
}

function roundPercent(value) {
  const clamped = Math.max(0, Math.min(100, value));
  const rounded = Math.round(clamped * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Mirrors lib/quota-pace.ts and macOS QuotaPace: compares actual remaining
 * quota share against the linear time remaining in the cycle.
 */
export function computeWindowPace(window, now = Date.now()) {
  if (!window || !Number.isFinite(now)) return null;
  const { usedPercent: used, durationSeconds, resetsAt, cycleStartAt } = window;
  if (
    window.resetDate ||
    typeof resetsAt !== "string" ||
    !resetsAt ||
    (cycleStartAt !== undefined && cycleStartAt !== null && typeof cycleStartAt !== "string") ||
    typeof durationSeconds !== "number" ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    used > 100
  ) {
    return null;
  }

  const end = quotaTimestamp(resetsAt);
  const left = end - now;
  const span = durationSeconds * 1000;
  const approximate = !cycleStartAt && span === 30 * DAY_MS;
  if (
    !Number.isFinite(span) ||
    span <= 0 ||
    !Number.isFinite(left) ||
    left <= 0 ||
    left > (approximate ? 31 * DAY_MS : span)
  ) {
    return null;
  }
  if (cycleStartAt) {
    const start = quotaTimestamp(cycleStartAt);
    if (!Number.isFinite(start) || start > now || Math.abs(end - start - span) >= 1000) {
      return null;
    }
  }

  const share = Math.min(1, left / span);
  const targetRemainingPercent = Math.round(100 * share);
  const deltaPercent = targetRemainingPercent - Math.round(100 - used);
  const status =
    deltaPercent > 5 ? "over" : deltaPercent < -5 ? "under" : "on_track";
  return {
    targetRemainingPercent,
    deltaPercent,
    status,
    approximate,
  };
}

export function formatCountdown(resetsAt, now = Date.now()) {
  if (!resetsAt || typeof resetsAt !== "string") return null;
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target) || !Number.isFinite(now)) return null;
  const difference = target - now;
  if (difference <= 0) return "awaiting refresh";
  const minutes = Math.max(1, Math.floor(difference / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const restMinutes = minutes % 60;
  if (days > 0) return hours ? `in ${days}d ${hours}h` : `in ${days}d`;
  if (hours > 0) return restMinutes ? `in ${hours}h ${restMinutes}m` : `in ${hours}h`;
  return `in ${restMinutes}m`;
}

function formatResetDate(resetDate) {
  if (typeof resetDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(resetDate)) {
    return null;
  }
  const date = new Date(`${resetDate}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat(LOCALE, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function formatTokensCompact(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "—";
  }
  const normalized = value === 0 ? 0 : value;
  const magnitude = Math.abs(normalized);
  return new Intl.NumberFormat(LOCALE, {
    notation: magnitude >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: magnitude >= 1_000_000 ? 2 : 1,
  }).format(normalized);
}

export function formatBalanceAmount(value, unit, approximate = false) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const normalized = value === 0 ? 0 : value;
  const normalizedUnit = String(unit || "").trim();
  const upper = normalizedUnit.toUpperCase();
  let formatted;
  if (normalizedUnit.toLowerCase() === "tokens") {
    formatted = `${formatTokensCompact(normalized)} tokens`;
  } else if (CURRENCIES.has(upper)) {
    formatted = new Intl.NumberFormat(LOCALE, {
      style: "currency",
      currency: upper,
      currencyDisplay: "narrowSymbol",
    }).format(normalized);
  } else {
    const numberText = new Intl.NumberFormat(LOCALE, {
      maximumFractionDigits: normalized % 1 ? 1 : 0,
    }).format(normalized);
    const suffix = !upper || upper === "CREDITS" ? "" : ` ${upper}`;
    formatted = `${numberText}${suffix}`;
  }
  return `${approximate ? "≈" : ""}${formatted}`;
}

function formatAge(iso, now = Date.now()) {
  if (!iso || typeof iso !== "string") return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return null;
  const ageMs = now - at;
  if (ageMs < 60_000) return "just now";
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatRunwayShort(runwayDays) {
  if (typeof runwayDays !== "number" || !Number.isFinite(runwayDays) || runwayDays < 0) {
    return null;
  }
  if (runwayDays < 1) return "≈<1d left";
  if (runwayDays > 365) return "≈365+d left";
  return `≈${Math.round(runwayDays)}d left`;
}

function observedTodayTokens(provider) {
  const candidates = [];
  if (Array.isArray(provider?.tokenEstimates)) {
    candidates.push(...provider.tokenEstimates);
  }
  if (provider?.tokenUsage && typeof provider.tokenUsage === "object") {
    candidates.push(provider.tokenUsage);
  }
  for (const entry of candidates) {
    if (
      entry &&
      entry.periodId === "today" &&
      entry.basis !== "quota_percentage" &&
      typeof entry.totalTokens === "number" &&
      Number.isFinite(entry.totalTokens) &&
      entry.totalTokens >= 0
    ) {
      return Math.round(entry.totalTokens);
    }
  }
  return null;
}

function isProviderStale(provider, now) {
  if (provider?.state !== "ready") return false;
  if (provider.sourceKind === "manual") return false;
  const readAt = Date.parse(provider.updatedAt || "");
  const staleAfter = String(provider.id || "").startsWith("claude")
    ? CLAUDE_STALE_AFTER_MS
    : STALE_AFTER_MS;
  return !Number.isFinite(readAt) || now - readAt > staleAfter;
}

function summarizeWindow(window, now) {
  const usedPercent = roundPercent(window.usedPercent);
  const remainingPercent = roundPercent(100 - usedPercent);
  const resetsAt =
    typeof window.resetsAt === "string" && Number.isFinite(Date.parse(window.resetsAt))
      ? window.resetsAt
      : null;
  const resetDate =
    typeof window.resetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(window.resetDate)
      ? window.resetDate
      : null;
  const resetsIn = resetsAt
    ? formatCountdown(resetsAt, now)
    : resetDate
      ? formatResetDate(resetDate)
      : null;
  const durationSeconds =
    typeof window.durationSeconds === "number" &&
    Number.isFinite(window.durationSeconds) &&
    window.durationSeconds > 0
      ? window.durationSeconds
      : null;
  return {
    id: String(window.id),
    label: sanitizeText(window.label) || String(window.id),
    durationSeconds,
    usedPercent,
    remainingPercent,
    resetsAt,
    resetDate,
    resetsIn,
    pace: computeWindowPace(window, now),
  };
}

function selectPrimaryWindow(windows) {
  if (!windows.length) return null;
  const weekly = windows.find((w) => w.id === "weekly");
  if (weekly) return weekly;
  return [...windows].sort(
    (a, b) => (b.durationSeconds ?? 0) - (a.durationSeconds ?? 0),
  )[0];
}

function summarizeProvider(provider, now) {
  const id = String(provider?.id || "unknown");
  const name = sanitizeText(provider?.name) || id;
  const state =
    provider?.state === "ready" ||
    provider?.state === "waiting" ||
    provider?.state === "needs_configuration" ||
    provider?.state === "auth_error" ||
    provider?.state === "error"
      ? provider.state
      : "error";
  const billing = provider?.billing === "prepaid" ? "prepaid" : "subscription";
  const plan = sanitizeText(provider?.plan);
  const updatedAt =
    typeof provider?.updatedAt === "string" && Number.isFinite(Date.parse(provider.updatedAt))
      ? provider.updatedAt
      : null;
  const stale = isProviderStale(provider, now);
  const rawWindows = Array.isArray(provider?.windows) ? provider.windows : [];
  const windows =
    billing === "prepaid"
      ? []
      : rawWindows
          .filter(
            (w) =>
              w &&
              typeof w.id === "string" &&
              w.id &&
              w.id !== "balance" &&
              typeof w.usedPercent === "number" &&
              Number.isFinite(w.usedPercent) &&
              w.usedPercent >= 0 &&
              w.usedPercent <= 100,
          )
          .map((w) => summarizeWindow(w, now));
  const primaryWindow = selectPrimaryWindow(windows);

  let balance = null;
  if (
    provider?.balance &&
    typeof provider.balance === "object" &&
    typeof provider.balance.value === "number" &&
    Number.isFinite(provider.balance.value)
  ) {
    const unit = sanitizeText(provider.balance.unit) || "USD";
    const approximate = provider.balance.approximate === true;
    const spendRaw = provider.spend;
    const spend7d =
      spendRaw &&
      typeof spendRaw === "object" &&
      typeof spendRaw.amount === "number" &&
      Number.isFinite(spendRaw.amount) &&
      spendRaw.amount >= 0
        ? {
            amount: spendRaw.amount,
            unit: sanitizeText(spendRaw.unit) || unit,
            formatted: formatBalanceAmount(
              spendRaw.amount,
              sanitizeText(spendRaw.unit) || unit,
              false,
            ),
            runwayDays:
              typeof spendRaw.runwayDays === "number" &&
              Number.isFinite(spendRaw.runwayDays) &&
              spendRaw.runwayDays >= 0
                ? spendRaw.runwayDays
                : null,
          }
        : null;
    balance = {
      label: sanitizeText(provider.balance.label) || "Balance",
      value: provider.balance.value,
      unit,
      approximate,
      formatted: formatBalanceAmount(provider.balance.value, unit, approximate),
      spend7d,
    };
  }

  return {
    id,
    name,
    state,
    billing,
    plan,
    stale,
    updatedAt,
    primaryWindow,
    windows,
    balance,
    todayTokens: observedTodayTokens(provider),
    message: sanitizeText(provider?.message),
  };
}

/**
 * Pure transformer converting raw `/api/usage` JSON into a sanitized,
 * scripting-safe status summary (no secrets, no local paths, no hostnames).
 */
export function summarizeUsagePayload(
  payload,
  { collectorPort = DEFAULT_COLLECTOR_PORT, now = Date.now() } = {},
) {
  const port = validatePort(collectorPort);
  const rawProviders = Array.isArray(payload?.providers) ? payload.providers : [];
  const providers = rawProviders
    .filter((provider) => provider && typeof provider === "object" && !provider.mergedInto)
    .map((provider) => summarizeProvider(provider, now));

  let readyCount = 0;
  let attentionCount = 0;
  let lowestRemainingPercent = null;
  let lowestProviderId = null;
  let todayTokens = 0;
  let todayTokenProviders = 0;

  for (const provider of providers) {
    if (provider.state === "ready") {
      readyCount += 1;
      if (provider.primaryWindow) {
        const rem = provider.primaryWindow.remainingPercent;
        if (lowestRemainingPercent === null || rem < lowestRemainingPercent) {
          lowestRemainingPercent = rem;
          lowestProviderId = provider.id;
        }
      }
      if (provider.todayTokens !== null) {
        todayTokens += provider.todayTokens;
        todayTokenProviders += 1;
      }
    } else {
      attentionCount += 1;
    }
  }

  const generatedAt =
    typeof payload?.generatedAt === "string" && Number.isFinite(Date.parse(payload.generatedAt))
      ? payload.generatedAt
      : null;
  const collector = payload?.collector && typeof payload.collector === "object"
    ? payload.collector
    : {};

  return {
    ok: true,
    collectorPort: port,
    generatedAt,
    collector: {
      version: sanitizeText(collector.version) || "unknown",
      state: sanitizeText(collector.state) || "unknown",
      pollIntervalMs:
        typeof collector.pollIntervalMs === "number" &&
        Number.isFinite(collector.pollIntervalMs)
          ? collector.pollIntervalMs
          : null,
      message: sanitizeText(collector.message),
    },
    summary: {
      totalProviders: providers.length,
      readyCount,
      attentionCount,
      lowestRemainingPercent,
      lowestProviderId,
      todayTokens,
      todayTokenProviders,
    },
    providers,
  };
}

async function readBoundedJson(response, maxBytes = MAX_USAGE_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error("Response too large");
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Response too large");
    }
    return JSON.parse(text);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk =
        value instanceof Uint8Array ? value : Buffer.from(String(value), "utf8");
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Response too large");
      }
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return JSON.parse(text);
}

function isUsageSnapshot(payload) {
  return (
    Boolean(payload) &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Boolean(payload.collector) &&
    typeof payload.collector === "object" &&
    Array.isArray(payload.providers)
  );
}

/**
 * Queries the running local collector and returns a sanitized status report.
 */
export async function runStatus({
  collectorPort = DEFAULT_COLLECTOR_PORT,
  timeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
} = {}) {
  const port = validatePort(collectorPort);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/usage`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        error: "collector_not_running",
        collectorPort: port,
        message: collectorNotRunningMessage(port),
      };
    }
    const payload = await readBoundedJson(response);
    if (!isUsageSnapshot(payload)) {
      return {
        ok: false,
        error: "collector_not_running",
        collectorPort: port,
        message: collectorNotRunningMessage(port),
      };
    }
    return summarizeUsagePayload(payload, { collectorPort: port, now });
  } catch {
    return {
      ok: false,
      error: "collector_not_running",
      collectorPort: port,
      message: collectorNotRunningMessage(port),
    };
  }
}

function formatPaceCell(pace) {
  if (!pace) return "—";
  const prefix = pace.approximate ? "≈" : "";
  if (pace.status === "over") return `${prefix}+${pace.deltaPercent}pt fast`;
  if (pace.status === "under") return `${prefix}${Math.abs(pace.deltaPercent)}pt spare`;
  return `${prefix}on pace`;
}

function formatPercentShort(percent) {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return "—";
  const rounded = Math.round(percent);
  if (rounded === 0 && percent > 0) return "<1%";
  if (rounded === 100 && percent < 100) return ">99%";
  return `${rounded}%`;
}

function paint(text, code, enabled) {
  if (!enabled || !code) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

/**
 * Formats a `runStatus` report as a crisp, readable terminal table.
 */
export function formatStatusReport(
  report,
  { now = Date.now(), color = false } = {},
) {
  if (!report?.ok) {
    return `${report?.message || collectorNotRunningMessage()}\n`;
  }

  const age = formatAge(report.generatedAt, now);
  const headerBits = [
    `AI Usage Hub`,
    `collector v${report.collector.version} (${report.collector.state}, 127.0.0.1:${report.collectorPort})`,
  ];
  if (age) headerBits.push(`updated ${age}`);
  const lines = [paint(headerBits.join(" · "), "1", color)];

  if (report.collector.state === "error" && report.collector.message) {
    lines.push(paint(`[ERROR] ${report.collector.message}`, "31", color));
  }

  if (report.providers.length === 0) {
    lines.push("");
    lines.push(
      report.collector.state === "starting"
        ? "Collector is starting — initial readings are not ready yet."
        : "No AI providers reported yet.",
    );
    return `${lines.join("\n")}\n`;
  }

  const rows = [];
  for (const provider of report.providers) {
    const today =
      provider.todayTokens !== null
        ? `${formatTokensCompact(provider.todayTokens)} tok`
        : "—";

    if (provider.state !== "ready") {
      const stateText =
        provider.state === "waiting" ? "first reading" :
        provider.state === "needs_configuration"
          ? "needs setup"
          : provider.state === "auth_error"
            ? "auth error"
            : "error";
      rows.push({
        provider: provider.name,
        left: stateText,
        leftColor: ["needs_configuration", "waiting"].includes(provider.state) ? "33" : "31",
        pace: "—",
        paceColor: null,
        reset: "—",
        today,
        sublines: provider.message ? [`  ${provider.message}`] : [],
      });
      continue;
    }

    if (provider.billing === "prepaid" && provider.balance) {
      const spend = provider.balance.spend7d;
      const pace = spend ? `7d ${spend.formatted}` : "—";
      const reset = formatRunwayShort(spend?.runwayDays) || "—";
      rows.push({
        provider: provider.name,
        left: provider.balance.formatted,
        leftColor: "32",
        pace,
        paceColor: null,
        reset,
        today,
        sublines: [],
      });
      continue;
    }

    const primary = provider.primaryWindow;
    const leftText = primary
      ? `${formatPercentShort(primary.remainingPercent)}${provider.stale ? " (stale)" : ""}`
      : provider.balance
        ? provider.balance.formatted
        : "ready";
    const leftColor = primary
      ? primary.remainingPercent <= 15
        ? "31"
        : primary.remainingPercent <= 30 || provider.stale
          ? "33"
          : "32"
      : "32";
    const paceText = primary ? formatPaceCell(primary.pace) : "—";
    const paceColor =
      primary?.pace?.status === "over"
        ? "33"
        : primary?.pace?.status === "under"
          ? "32"
          : null;
    const resetText = primary?.resetsIn || "—";

    const sublines = [];
    for (const win of provider.windows) {
      if (primary && win.id === primary.id) continue;
      const bits = [`${win.label}: ${formatPercentShort(win.remainingPercent)} left`];
      if (win.pace) bits.push(formatPaceCell(win.pace));
      if (win.resetsIn) bits.push(win.resetsIn);
      sublines.push(`  ${bits.join(" · ")}`);
    }
    if (primary && provider.balance) {
      sublines.push(`  ${provider.balance.label}: ${provider.balance.formatted}`);
    }

    rows.push({
      provider: provider.name,
      left: leftText,
      leftColor,
      pace: paceText,
      paceColor,
      reset: resetText,
      today,
      sublines,
    });
  }

  const widths = {
    provider: Math.max("PROVIDER".length, ...rows.map((r) => r.provider.length)),
    left: Math.max("LEFT".length, ...rows.map((r) => r.left.length)),
    pace: Math.max("PACE".length, ...rows.map((r) => r.pace.length)),
    reset: Math.max("RESET".length, ...rows.map((r) => r.reset.length)),
    today: Math.max("TODAY".length, ...rows.map((r) => r.today.length)),
  };

  const pad = (text, width) => text.padEnd(width);
  const padRight = (text, width) => text.padStart(width);

  lines.push("");
  lines.push(
    paint(
      [
        pad("PROVIDER", widths.provider),
        padRight("LEFT", widths.left),
        pad("PACE", widths.pace),
        pad("RESET", widths.reset),
        padRight("TODAY", widths.today),
      ].join("  "),
      "2",
      color,
    ),
  );

  for (const row of rows) {
    lines.push(
      [
        pad(row.provider, widths.provider),
        paint(padRight(row.left, widths.left), row.leftColor, color),
        paint(pad(row.pace, widths.pace), row.paceColor, color),
        pad(row.reset, widths.reset),
        padRight(row.today, widths.today),
      ].join("  "),
    );
    for (const sub of row.sublines) {
      lines.push(paint(sub, "2", color));
    }
  }

  const summaryBits = [
    `${report.summary.readyCount}/${report.summary.totalProviders} ready`,
  ];
  if (report.summary.lowestRemainingPercent !== null) {
    const lowest = report.providers.find(
      (p) => p.id === report.summary.lowestProviderId,
    );
    summaryBits.push(
      `lowest ${formatPercentShort(report.summary.lowestRemainingPercent)} (${lowest?.name || report.summary.lowestProviderId})`,
    );
  }
  if (report.summary.todayTokenProviders > 0) {
    summaryBits.push(
      `today ${formatTokensCompact(report.summary.todayTokens)} tokens`,
    );
  }
  lines.push("");
  lines.push(`Summary: ${summaryBits.join(" · ")}`);
  return `${lines.join("\n")}\n`;
}
