/** Pure display formatters shared by the dashboard client components. */
import type { BalanceSpend, Provider } from "./usage-types";

// The page is written in English, so its figures are too: a German browser
// would print 201,243 tokens as "201.243", an Arabic one in other digits.
const LOCALE = "en-US";

// Dates read in English as well, but 14:30 against 2:30 PM stays the reader's
// own habit. Cache formatters to avoid reconstructing Intl instances per card.
let cachedHourCycle: Intl.DateTimeFormatOptions["hourCycle"];
let hourCycleResolved = false;
const dateFormatCache = new Map<string, Intl.DateTimeFormat>();

function resolveHourCycle() {
  if (!hourCycleResolved) {
    cachedHourCycle = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
    }).resolvedOptions().hourCycle as Intl.DateTimeFormatOptions["hourCycle"];
    hourCycleResolved = true;
  }
  return cachedHourCycle;
}

function dateFormat(options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify(options);
  let formatter = dateFormatCache.get(key);
  if (!formatter) {
    const hourCycle = options.hour ? resolveHourCycle() : undefined;
    formatter = new Intl.DateTimeFormat(LOCALE, { ...options, hourCycle });
    dateFormatCache.set(key, formatter);
  }
  return formatter;
}

export function clamp(value: number) {
  if (Number.isNaN(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/**
 * Whole percent by default. A sliver is never rounded away to nothing, nor up
 * to all of it: 0.4% left is not "0% remaining".
 */
export function formatPercent(value: number | null, maximumFractionDigits = 0) {
  if (value === null || !Number.isFinite(value)) return "—";
  const normalized = value === 0 ? 0 : value;
  if (maximumFractionDigits === 0) {
    const rounded = Math.round(normalized);
    if (rounded === 0 && normalized > 0) return "<1%";
    if (rounded === 100 && normalized < 100) return ">99%";
    return `${rounded === 0 ? 0 : rounded}%`;
  }
  return `${new Intl.NumberFormat(LOCALE, { maximumFractionDigits }).format(normalized)}%`;
}

export function formatNumber(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  const normalized = value === 0 ? 0 : value;
  return new Intl.NumberFormat(LOCALE, {
    maximumFractionDigits: normalized % 1 ? 1 : 0,
  }).format(normalized);
}

export function formatTokens(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  const normalized = value === 0 ? 0 : value;
  const magnitude = Math.abs(normalized);
  return new Intl.NumberFormat(LOCALE, {
    notation: magnitude >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: magnitude >= 1_000_000 ? 2 : 1,
  }).format(normalized);
}

export function exactTokens(value: number) {
  if (!Number.isFinite(value)) return "—";
  const normalized = value === 0 ? 0 : value;
  return `${new Intl.NumberFormat(LOCALE).format(normalized)} tokens`;
}

// ISO-4217 currencies supported by the runtime. Non-ISO 3-letter units (such
// as "PTS" or "RPM") stay plain counts rather than turning into "PTS 10.00".
const ISO_CURRENCIES: ReadonlySet<string> | null = (() => {
  try {
    return typeof Intl.supportedValuesOf === "function"
      ? new Set(Intl.supportedValuesOf("currency"))
      : null;
  } catch {
    return null;
  }
})();

/**
 * Money always shows its minor units: one decimal would turn $1.52 into $1.5
 * and €42.80 into 42.8 EUR. An overdrawn balance reads -$3.20. Credits and
 * bare counts keep the short form.
 */
export function formatBalance(value: number, unit: string) {
  if (!Number.isFinite(value)) return "—";
  const normalized = value === 0 ? 0 : value;
  const normalizedUnit = (unit || "").trim().toUpperCase();
  if (
    /^[A-Z]{3}$/.test(normalizedUnit) &&
    (ISO_CURRENCIES === null || ISO_CURRENCIES.has(normalizedUnit))
  ) {
    try {
      return new Intl.NumberFormat(LOCALE, {
        style: "currency",
        currency: normalizedUnit,
        // "¥", not "CN¥"; "$", not "CA$".
        currencyDisplay: "narrowSymbol",
      }).format(normalized);
    } catch {
      // Fall through to plain number + unit when currency is unsupported.
    }
  }
  const suffix =
    !normalizedUnit || normalizedUnit === "CREDITS" ? "" : ` ${normalizedUnit}`;
  return `${formatNumber(normalized)}${suffix}`;
}

/** Compact duration without leading "in", for projections like "~1d 18h". */
export function formatShortDuration(durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "—";
  const minutes = Math.max(1, Math.floor(durationMs / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const restMinutes = minutes % 60;
  if (days > 0) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`;
  return `${restMinutes}m`;
}

/** Percentage burn-rate allowance ("4.6%", "12%", "<0.1%"). */
export function formatPaceRate(value: number) {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value === 0) return "0%";
  if (value < 0.1) return "<0.1%";
  return `${new Intl.NumberFormat(LOCALE, {
    maximumFractionDigits: value >= 10 ? 0 : 1,
  }).format(value)}%`;
}

/**
 * A provider's balance as every view shows it: tokens in short form, money
 * and credits in full, "≈" in front of a figure the source only estimates.
 */
export function formatProviderBalance(
  balance: NonNullable<Provider["balance"]>,
) {
  const amount =
    balance.unit === "tokens"
      ? `${formatTokens(balance.value)} tokens`
      : formatBalance(balance.value, balance.unit);
  return `${balance.approximate ? "≈" : ""}${amount}`;
}

// The collector sums a seven-day window, but readings land on five-minute
// buckets and a sleeping machine skips some, so the first one rarely falls on
// the window's first minute. Half a day short still reads as the full week.
const FULL_WEEK_SECONDS = 6.5 * 86_400;

/** The observed-spend line of a prepaid source. */
export function formatSpend(spend: BalanceSpend | null | undefined) {
  if (!spend) return "Tracking spend from now";
  const amount =
    spend.amount > 0 && spend.amount < 0.01
      ? `<${formatBalance(0.01, spend.unit)}`
      : formatBalance(spend.amount, spend.unit);
  if (spend.periodSeconds >= FULL_WEEK_SECONDS) return `7-day spend ${amount}`;
  const since = validDate(spend.since);
  if (!since) return `Spent ${amount}`;
  return `Spent ${amount} since ${dateFormat({
    month: "short",
    day: "numeric",
  }).format(since)}`;
}

/**
 * How long a prepaid balance lasts at the observed pace, or null when there
 * is no pace to go by. A projection, so the text always opens with "≈".
 */
export function formatRunway(runwayDays: number | null | undefined) {
  if (
    runwayDays === null ||
    runwayDays === undefined ||
    !Number.isFinite(runwayDays) ||
    runwayDays < 0
  ) {
    return null;
  }
  if (runwayDays < 1) return "≈ under 1 day left at this pace";
  if (runwayDays > 365) return "≈ 365+ days left at this pace";
  const days = Math.round(runwayDays);
  return `≈ ${days} day${days === 1 ? "" : "s"} left at this pace`;
}

function validDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatCountdown(resetsAt: string | null, now = Date.now()) {
  if (!resetsAt) return "no reset time provided";
  const difference = new Date(resetsAt).getTime() - now;
  if (!Number.isFinite(difference)) return "reset time unknown";
  if (difference <= 0) return "awaiting refresh";
  const minutes = Math.max(1, Math.floor(difference / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const restMinutes = minutes % 60;
  // "in 1h", not "in 1h 0m".
  if (days > 0) return hours ? `in ${days}d ${hours}h` : `in ${days}d`;
  if (hours > 0) return restMinutes ? `in ${hours}h ${restMinutes}m` : `in ${hours}h`;
  return `in ${restMinutes}m`;
}

// The date formatters return a dash for a time they cannot parse: Intl would
// throw, and one bad timestamp must not blank the whole page.
export function formatResetDate(resetDate: string) {
  const date = validDate(resetDate);
  if (!date) return "—";
  return dateFormat({
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function formatQuotaReset(resetsAt: string) {
  const date = validDate(resetsAt);
  if (!date) return "—";
  return dateFormat({
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function formatShortDate(value: string) {
  const date = validDate(value);
  if (!date) return "—";
  return dateFormat({
    month: "numeric",
    day: "numeric",
  }).format(date);
}

export function formatUpdated(value: string | null) {
  if (!value) return "not connected yet";
  const date = validDate(value);
  if (!date) return "—";
  return dateFormat({
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

export function formatClock(date: Date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "--:--";
  // "9:58 PM" on a 12-hour clock; a 24-hour one keeps "09:58".
  return dateFormat({ hour: "numeric", minute: "2-digit" }).format(date);
}

export function formatAge(value: string | null, now = Date.now()) {
  if (!value) return "time unknown";
  const ageMs = now - new Date(value).getTime();
  if (!Number.isFinite(ageMs)) return "unknown";
  if (ageMs < 0) return "just now";
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
