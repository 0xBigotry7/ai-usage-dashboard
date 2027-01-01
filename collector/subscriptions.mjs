import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  FLOOR_RATES,
  convertCurrency,
  isSupportedCurrency,
  normalizeCurrencyCode,
  toUsd,
} from "./exchange-rates.mjs";

export const SUBSCRIPTIONS_SCHEMA_VERSION = 1;

/**
 * Maps client/tool identifiers to their billing/quota provider so local usage
 * rolls up strictly at provider granularity (NEVER per account!).
 */
export const LIMIT_PROVIDER_BY_CLIENT = Object.freeze({
  droid: "factory",
  zcode: "zai",
  qodercn: "qoder",
  dsh: "deepseek",
  mcode: "minimax",
  "claude-code": "claude",
  "claude-fable": "claude",
  "kimi-code": "kimi",
  "openai-codex": "codex",
  "opencode-local": "opencode",
});

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

export function defaultSubscriptionsPath(configDir = null, env = process.env) {
  const base =
    typeof configDir === "string" && configDir.trim()
      ? configDir.trim()
      : join(env?.HOME || homedir(), ".usage-hub");
  return join(base, "subscriptions.json");
}

/**
 * Strips multi-account suffixes (e.g. `antigravity--local` -> `antigravity`,
 * `claude--work` -> `claude`) and maps client aliases to provider IDs.
 */
export function normalizeLimitProvider(clientId) {
  if (typeof clientId !== "string") return "";
  const trimmed = clientId.trim().toLowerCase();
  if (!trimmed) return "";
  const base = trimmed.split("--")[0].trim();
  if (!base || base === "__proto__" || base === "constructor" || base === "prototype") return "";
  return Object.hasOwn(LIMIT_PROVIDER_BY_CLIENT, base) ? LIMIT_PROVIDER_BY_CLIENT[base] : base;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== "string") return false;
  const match = CALENDAR_DATE_RE.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  return true;
}

function parseCalendarDate(dateStr) {
  if (!isValidCalendarDate(dateStr)) {
    throw new Error(`Invalid calendar date "${String(dateStr)}": expected YYYY-MM-DD`);
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  return { year: y, month: m, day: d };
}

function formatCalendarDate(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Advances a calendar date `'YYYY-MM-DD'` by `months` anchored to the original start day
 * (e.g. Jan 31 + 1m -> Feb 28, + 2m -> Mar 31, + 3m -> Apr 30).
 */
export function addMonthsAnchored(dateStr, months) {
  if (!Number.isInteger(months)) {
    throw new Error(`months must be an integer, got ${String(months)}`);
  }
  const { year, month, day } = parseCalendarDate(dateStr);
  const totalMonths = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
  if (targetYear < 1 || targetYear > 9999) {
    throw new Error(`Resulting year out of range: ${targetYear}`);
  }
  const targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return formatCalendarDate(targetYear, targetMonth, targetDay);
}

export function daysBetweenCalendarDates(fromDateStr, toDateStr) {
  const from = parseCalendarDate(fromDateStr);
  const to = parseCalendarDate(toDateStr);
  const fromUtc = Date.UTC(from.year, from.month - 1, from.day);
  const toUtc = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((toUtc - fromUtc) / MS_PER_DAY);
}

export function shiftCalendarDate(dateStr, deltaDays) {
  if (!Number.isInteger(deltaDays)) {
    throw new Error(`deltaDays must be an integer, got ${String(deltaDays)}`);
  }
  const { year, month, day } = parseCalendarDate(dateStr);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatCalendarDate(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
  );
}

export function toLocalCalendarDate(now = Date.now()) {
  if (typeof now === "string" && isValidCalendarDate(now)) return now;
  const date = now instanceof Date ? now : new Date(Number.isFinite(now) ? now : Date.now());
  return formatCalendarDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function assertCurrency(raw, context) {
  if (!isSupportedCurrency(raw)) {
    throw new Error(`Unsupported currency "${String(raw)}" in ${context}`);
  }
  return normalizeCurrencyCode(raw);
}

function assertMinorAmount(value, fieldName, context) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative integer hundredth in ${context}`);
  }
  return value;
}

function validatePeriod(raw, entryCurrency, idx, entryId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid period[${idx}] in subscription "${entryId}"`);
  }
  if (!isValidCalendarDate(raw.startDate)) {
    throw new Error(`Invalid startDate in subscription "${entryId}" period[${idx}]`);
  }
  let endDate = null;
  if (raw.endDate !== null && raw.endDate !== undefined && raw.endDate !== "") {
    if (!isValidCalendarDate(raw.endDate)) {
      throw new Error(`Invalid endDate in subscription "${entryId}" period[${idx}]`);
    }
    if (raw.endDate < raw.startDate) {
      throw new Error(`endDate precedes startDate in subscription "${entryId}" period[${idx}]`);
    }
    endDate = raw.endDate;
  }
  const amountMinor = assertMinorAmount(
    raw.amountMinor,
    "amountMinor",
    `subscription "${entryId}" period[${idx}]`,
  );
  const currency = assertCurrency(
    raw.currency ?? entryCurrency,
    `subscription "${entryId}" period[${idx}]`,
  );
  const interval = raw.interval === "year" ? "year" : raw.interval === "month" ? "month" : null;
  if (!interval) {
    throw new Error(`Invalid interval "${String(raw.interval)}" in subscription "${entryId}" period[${idx}]`);
  }
  const intervalCount = raw.intervalCount ?? 1;
  if (!Number.isSafeInteger(intervalCount) || intervalCount < 1) {
    throw new Error(`intervalCount must be a positive integer in subscription "${entryId}" period[${idx}]`);
  }
  return {
    startDate: raw.startDate,
    endDate,
    amountMinor,
    currency,
    interval,
    intervalCount,
  };
}

function validateTopUp(raw, entryCurrency, idx, entryId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid topUps[${idx}] in topup "${entryId}"`);
  }
  if (!isValidCalendarDate(raw.date)) {
    throw new Error(`Invalid date in topup "${entryId}" topUps[${idx}]`);
  }
  const amountMinor = assertMinorAmount(
    raw.amountMinor,
    "amountMinor",
    `topup "${entryId}" topUps[${idx}]`,
  );
  const currency = assertCurrency(
    raw.currency ?? entryCurrency,
    `topup "${entryId}" topUps[${idx}]`,
  );

  let creditAmountMinor = null;
  let creditCurrency = null;
  if (raw.creditAmountMinor !== null && raw.creditAmountMinor !== undefined) {
    creditAmountMinor = assertMinorAmount(
      raw.creditAmountMinor,
      "creditAmountMinor",
      `topup "${entryId}" topUps[${idx}]`,
    );
    creditCurrency = assertCurrency(
      raw.creditCurrency ?? currency,
      `topup "${entryId}" topUps[${idx}]`,
    );
  }

  return {
    date: raw.date,
    amountMinor,
    currency,
    ...(creditAmountMinor !== null ? { creditAmountMinor, creditCurrency } : {}),
  };
}

export function validateSubscriptionsData(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Subscriptions ledger must be an object or array of entries");
  }
  const rawEntries = Array.isArray(raw) ? raw : raw.entries;
  if (!Array.isArray(rawEntries)) {
    throw new Error("Subscriptions ledger must contain an entries array");
  }

  const seenIds = new Set();
  const entries = rawEntries.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid subscription entry at index ${idx}`);
    }
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
    if (!id) throw new Error(`Entry at index ${idx} requires a non-empty id`);
    if (seenIds.has(id)) throw new Error(`Duplicate subscription entry id "${id}"`);
    seenIds.add(id);

    const provider = normalizeLimitProvider(entry.provider);
    if (!provider) throw new Error(`Entry "${id}" requires a non-empty provider`);

    const kind = entry.kind === "subscription" || entry.kind === "topup" ? entry.kind : null;
    if (!kind) throw new Error(`Entry "${id}" has unsupported kind "${String(entry.kind)}"`);

    const currency = assertCurrency(entry.currency ?? "USD", `entry "${id}"`);
    const label =
      typeof entry.label === "string" && entry.label.trim() ? entry.label.trim().slice(0, 120) : null;

    if (kind === "subscription") {
      if (!Array.isArray(entry.periods)) {
        throw new Error(`Subscription "${id}" must have a periods array`);
      }
      const periods = entry.periods
        .map((p, pIdx) => validatePeriod(p, currency, pIdx, id))
        .sort((a, b) => a.startDate.localeCompare(b.startDate));
      return {
        id,
        provider,
        kind,
        ...(label ? { label } : {}),
        currency,
        periods,
      };
    }

    if (!Array.isArray(entry.topUps)) {
      throw new Error(`Top-up ledger "${id}" must have a topUps array`);
    }
    const topUps = entry.topUps
      .map((t, tIdx) => validateTopUp(t, currency, tIdx, id))
      // Stored newest-first by calendar date.
      .sort((a, b) => b.date.localeCompare(a.date));
    return {
      id,
      provider,
      kind,
      ...(label ? { label } : {}),
      currency,
      topUps,
    };
  });

  return {
    version: SUBSCRIPTIONS_SCHEMA_VERSION,
    entries,
  };
}

/**
 * Reads `~/.usage-hub/subscriptions.json` (or custom path). Returns an empty ledger on ENOENT.
 */
export async function readSubscriptions(filePath = defaultSubscriptionsPath()) {
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    return validateSubscriptionsData(raw);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { version: SUBSCRIPTIONS_SCHEMA_VERSION, entries: [] };
    }
    throw error;
  }
}

/**
 * Atomically writes subscriptions ledger with strict schema validation and 0600 permissions.
 */
export async function saveSubscriptions(data, filePath = defaultSubscriptionsPath()) {
  const validated = validateSubscriptionsData(data);
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(validated, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    await rename(tmp, filePath);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return validated;
}

function periodIntervalMonths(period) {
  return period.interval === "year" ? period.intervalCount * 12 : period.intervalCount;
}

function minorToUsd(amountMinor, currency, rates) {
  const usd = toUsd(amountMinor / 100, currency, rates);
  return usd ?? 0;
}

function computeEntryMonthlyPaidUsd(entry, today, rates) {
  if (entry.kind === "subscription") {
    let total = 0;
    for (const period of entry.periods) {
      // Ended or future-scheduled periods contribute 0.
      if (period.startDate > today) continue;
      if (period.endDate && period.endDate < today) continue;
      const periodUsd = minorToUsd(period.amountMinor, period.currency, rates);
      total += periodUsd / periodIntervalMonths(period);
    }
    return total;
  }

  const currentMonth = today.slice(0, 7);
  let total = 0;
  for (const topUp of entry.topUps) {
    if (topUp.date.slice(0, 7) === currentMonth && topUp.date <= today) {
      total += minorToUsd(topUp.amountMinor, topUp.currency, rates);
    }
  }
  return total;
}

function computeEntryEarliestPaidDate(entry) {
  let earliest = null;
  if (entry.kind === "subscription") {
    for (const period of entry.periods) {
      if (!earliest || period.startDate < earliest) earliest = period.startDate;
    }
  } else {
    for (const topUp of entry.topUps) {
      if (!earliest || topUp.date < earliest) earliest = topUp.date;
    }
  }
  return earliest;
}

function computeEntryBilledInRangeUsd(entry, fromDate, toDate, rates) {
  if (fromDate > toDate) return 0;
  let total = 0;

  if (entry.kind === "subscription") {
    for (const period of entry.periods) {
      if (period.startDate > toDate) continue;
      if (period.endDate && period.endDate < fromDate) continue;
      const stepMonths = periodIntervalMonths(period);
      const chargeUsd = minorToUsd(period.amountMinor, period.currency, rates);
      let k = 0;
      for (;;) {
        const cycleDate = addMonthsAnchored(period.startDate, k * stepMonths);
        if (cycleDate > toDate) break;
        if (period.endDate && cycleDate > period.endDate) break;
        if (cycleDate >= fromDate) {
          total += chargeUsd;
        }
        k += 1;
        if (k > 1200) break;
      }
    }
    return total;
  }

  for (const topUp of entry.topUps) {
    if (topUp.date >= fromDate && topUp.date <= toDate) {
      total += minorToUsd(topUp.amountMinor, topUp.currency, rates);
    }
  }
  return total;
}

function rollupUsageMap(usageByProviderUsd) {
  const rolled = new Map();
  if (!usageByProviderUsd || typeof usageByProviderUsd !== "object") return rolled;
  for (const [rawKey, rawCost] of Object.entries(usageByProviderUsd)) {
    const provider = normalizeLimitProvider(rawKey);
    const cost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0;
    if (!provider) continue;
    rolled.set(provider, (rolled.get(provider) ?? 0) + cost);
  }
  return rolled;
}

function rollupDailyUsage(dailyUsageByProviderUsd) {
  const byProvider = new Map();
  if (!dailyUsageByProviderUsd) return byProvider;

  const addRow = (rawProvider, date, costUsd) => {
    const provider = normalizeLimitProvider(rawProvider);
    if (!provider || !isValidCalendarDate(date)) return;
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return;
    let dateMap = byProvider.get(provider);
    if (!dateMap) {
      dateMap = new Map();
      byProvider.set(provider, dateMap);
    }
    dateMap.set(date, (dateMap.get(date) ?? 0) + costUsd);
  };

  if (Array.isArray(dailyUsageByProviderUsd)) {
    for (const row of dailyUsageByProviderUsd) {
      if (!row || typeof row !== "object") continue;
      addRow(row.provider ?? row.client ?? row.tool, row.date, row.costUsd ?? row.cost);
    }
    return byProvider;
  }

  if (typeof dailyUsageByProviderUsd === "object") {
    for (const [rawProvider, value] of Object.entries(dailyUsageByProviderUsd)) {
      if (Array.isArray(value)) {
        for (const row of value) {
          if (!row || typeof row !== "object") continue;
          addRow(rawProvider, row.date, row.costUsd ?? row.cost);
        }
      } else if (value && typeof value === "object") {
        for (const [date, cost] of Object.entries(value)) {
          addRow(rawProvider, date, cost);
        }
      }
    }
  }
  return byProvider;
}

function rollupBalances(balancesByProvider) {
  const map = new Map();
  if (!balancesByProvider || typeof balancesByProvider !== "object") return map;
  for (const [rawKey, rawBal] of Object.entries(balancesByProvider)) {
    const provider = normalizeLimitProvider(rawKey);
    if (!provider || rawBal === null || rawBal === undefined) continue;
    if (typeof rawBal === "number" && Number.isFinite(rawBal) && rawBal >= 0) {
      map.set(provider, { remaining: rawBal, currency: "USD" });
    } else if (typeof rawBal === "object" && !Array.isArray(rawBal)) {
      const val = rawBal.remaining ?? rawBal.value ?? rawBal.balance;
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        const currency = normalizeCurrencyCode(rawBal.currency ?? rawBal.unit ?? "USD", "USD");
        map.set(provider, { remaining: val, currency });
      }
    }
  }
  return map;
}

function computeTopUpProjection(topUpEntries, balance, today, rates) {
  if (!topUpEntries.length || !balance) return null;
  const allTopUps = [];
  for (const entry of topUpEntries) {
    for (const topUp of entry.topUps) {
      if (topUp.date <= today) {
        allTopUps.push({ ...topUp, entryCurrency: entry.currency });
      }
    }
  }
  if (allTopUps.length === 0) return null;

  let firstTopUpDate = allTopUps[0].date;
  let poured = 0;
  for (const topUp of allTopUps) {
    if (topUp.date < firstTopUpDate) firstTopUpDate = topUp.date;
    const effectiveMinor = topUp.creditAmountMinor ?? topUp.amountMinor;
    const effectiveCurrency =
      topUp.creditAmountMinor !== undefined && topUp.creditAmountMinor !== null
        ? (topUp.creditCurrency ?? topUp.currency ?? topUp.entryCurrency)
        : (topUp.currency ?? topUp.entryCurrency);
    const converted = convertCurrency(effectiveMinor / 100, effectiveCurrency, balance.currency, rates);
    if (converted !== null) {
      poured += converted;
    }
  }

  const remaining = balance.remaining;
  const spent = poured - remaining;
  const daysElapsed = daysBetweenCalendarDates(firstTopUpDate, today);
  const dailyBurn = daysElapsed > 0 && spent > 0 ? spent / daysElapsed : null;
  const daysRemaining =
    remaining <= 0
      ? 0
      : dailyBurn !== null && dailyBurn > 0
        ? Math.floor(remaining / dailyBurn)
        : null;

  return {
    poured,
    remaining,
    spent,
    currency: balance.currency,
    firstTopUpDate,
    daysElapsed,
    dailyBurn,
    daysRemaining,
  };
}

function computeProviderYearUsage(provider, fromDate, today, usageMap, dailyMap, monthlyUsageByProviderUsd) {
  const dailyRows = dailyMap.get(provider);
  const startMonth = fromDate.slice(0, 7);
  const endMonth = today.slice(0, 7);

  // If monthly usage breakdown is provided, sum months in [startMonth..endMonth] and subtract
  // daily rows < fromDate inside the starting month so mid-month signups aren't inflated.
  const rawMonthly = monthlyUsageByProviderUsd?.[provider];
  if (rawMonthly && typeof rawMonthly === "object") {
    let total = 0;
    for (const [monthKey, cost] of Object.entries(rawMonthly)) {
      if (monthKey >= startMonth && monthKey <= endMonth && typeof cost === "number" && Number.isFinite(cost)) {
        total += Math.max(0, cost);
      }
    }
    if (dailyRows) {
      for (const [date, cost] of dailyRows.entries()) {
        if (date.slice(0, 7) === startMonth && date < fromDate) {
          total -= cost;
        }
      }
    }
    return Math.max(0, total);
  }

  // If full daily rows exist for this provider, sum strictly inside [fromDate, today].
  if (dailyRows && dailyRows.size > 0) {
    let hasInRange = false;
    let inRangeTotal = 0;
    let preFromStartMonthTotal = 0;
    for (const [date, cost] of dailyRows.entries()) {
      if (date >= fromDate && date <= today) {
        hasInRange = true;
        inRangeTotal += cost;
      } else if (date.slice(0, 7) === startMonth && date < fromDate) {
        preFromStartMonthTotal += cost;
      }
    }
    if (hasInRange) {
      return inRangeTotal;
    }
    // Fallback when caller supplied aggregate usageByProviderUsd plus only pre-from daily rows.
    const aggregate = usageMap.get(provider) ?? 0;
    return Math.max(0, aggregate - preFromStartMonthTotal);
  }

  return usageMap.get(provider) ?? 0;
}

/**
 * Computes provider-level subscription payback multiples, top-up burn projections,
 * and aggregate fleet payback (strictly excluding unpaired zero-paid or zero-usage providers).
 */
export function computePaybackSummary({
  subscriptions = { version: SUBSCRIPTIONS_SCHEMA_VERSION, entries: [] },
  usageByProviderUsd = {},
  dailyUsageByProviderUsd = null,
  monthlyUsageByProviderUsd = null,
  balancesByProvider = {},
  rates = FLOOR_RATES,
  now = Date.now(),
  scope = "month",
  windowFrom: requestedWindowFrom = null,
  windowTo: requestedWindowTo = null,
} = {}) {
  const normalizedLedger = validateSubscriptionsData(subscriptions);
  const today = isValidCalendarDate(requestedWindowTo) ? requestedWindowTo : toLocalCalendarDate(now);
  const effectiveScope =
    scope === "year" ? "year" : scope === "rolling_30d" ? "rolling_30d" : "month";
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const rollingWindowFrom = isValidCalendarDate(requestedWindowFrom)
    ? requestedWindowFrom
    : shiftCalendarDate(today, -29);

  const usageMap = rollupUsageMap(usageByProviderUsd);
  const dailyMap = rollupDailyUsage(dailyUsageByProviderUsd);
  const balanceMap = rollupBalances(balancesByProvider);

  const entriesByProvider = new Map();
  for (const entry of normalizedLedger.entries) {
    let list = entriesByProvider.get(entry.provider);
    if (!list) {
      list = [];
      entriesByProvider.set(entry.provider, list);
    }
    list.push(entry);
  }

  const allProviders = new Set([
    ...entriesByProvider.keys(),
    ...usageMap.keys(),
    ...dailyMap.keys(),
  ]);
  if (monthlyUsageByProviderUsd && typeof monthlyUsageByProviderUsd === "object") {
    for (const key of Object.keys(monthlyUsageByProviderUsd)) {
      const norm = normalizeLimitProvider(key);
      if (norm) allProviders.add(norm);
    }
  }

  // Normalize monthly usage map by provider as well.
  let normalizedMonthly = null;
  if (monthlyUsageByProviderUsd && typeof monthlyUsageByProviderUsd === "object") {
    normalizedMonthly = {};
    for (const [rawKey, monthMap] of Object.entries(monthlyUsageByProviderUsd)) {
      const provider = normalizeLimitProvider(rawKey);
      if (!provider || !monthMap || typeof monthMap !== "object") continue;
      if (!normalizedMonthly[provider]) normalizedMonthly[provider] = {};
      for (const [monthKey, val] of Object.entries(monthMap)) {
        if (typeof val === "number" && Number.isFinite(val)) {
          normalizedMonthly[provider][monthKey] = (normalizedMonthly[provider][monthKey] ?? 0) + val;
        }
      }
    }
  }

  const providers = [];
  const byProvider = {};
  let totalPaidUsd = 0;
  let totalUsageCostUsd = 0;
  let pairedPaidUsd = 0;
  let pairedUsageCostUsd = 0;
  const excludedProviders = [];

  for (const provider of [...allProviders].sort()) {
    const entries = entriesByProvider.get(provider) ?? [];
    const topUpEntries = entries.filter((e) => e.kind === "topup");

    let monthlyPaidUsd = 0;
    let firstPaidDate = null;
    for (const entry of entries) {
      monthlyPaidUsd += computeEntryMonthlyPaidUsd(entry, today, rates);
      const earliest = computeEntryEarliestPaidDate(entry);
      if (earliest && (!firstPaidDate || earliest < firstPaidDate)) {
        firstPaidDate = earliest;
      }
    }

    let paidUsd;
    let usageCostUsd;
    let windowFrom;
    if (effectiveScope === "year") {
      windowFrom = firstPaidDate && firstPaidDate > yearStart ? firstPaidDate : yearStart;
      paidUsd = 0;
      for (const entry of entries) {
        paidUsd += computeEntryBilledInRangeUsd(entry, windowFrom, today, rates);
      }
      usageCostUsd = computeProviderYearUsage(
        provider,
        windowFrom,
        today,
        usageMap,
        dailyMap,
        normalizedMonthly,
      );
    } else if (effectiveScope === "rolling_30d") {
      windowFrom = rollingWindowFrom;
      paidUsd = monthlyPaidUsd;
      const days = dailyMap.get(provider);
      if (days) {
        usageCostUsd = 0;
        for (const [date, cost] of days) {
          if (date >= windowFrom && date <= today) usageCostUsd += cost;
        }
      } else {
        usageCostUsd = usageMap.get(provider) ?? 0;
      }
    } else {
      windowFrom = `${today.slice(0, 7)}-01`;
      paidUsd = monthlyPaidUsd;
      const days = dailyMap.get(provider);
      if (days) {
        usageCostUsd = 0;
        for (const [date, cost] of days) {
          if (date >= windowFrom && date <= today) usageCostUsd += cost;
        }
      } else {
        usageCostUsd = normalizedMonthly?.[provider]?.[today.slice(0, 7)] ?? usageMap.get(provider) ?? 0;
      }
    }

    const valueMultiple = paidUsd > 0 && usageCostUsd > 0 ? usageCostUsd / paidUsd : null;
    const positiveRoi = valueMultiple !== null && valueMultiple >= 1.0;
    const formattedMultiple = valueMultiple !== null ? `${valueMultiple.toFixed(1)}×` : null;
    const topUpProjection = computeTopUpProjection(
      topUpEntries,
      balanceMap.get(provider) ?? null,
      today,
      rates,
    );

    totalPaidUsd += paidUsd;
    totalUsageCostUsd += usageCostUsd;
    if (paidUsd > 0 && usageCostUsd > 0) {
      pairedPaidUsd += paidUsd;
      pairedUsageCostUsd += usageCostUsd;
    } else if (paidUsd > 0 || usageCostUsd > 0) {
      excludedProviders.push(provider);
    }

    const row = {
      provider,
      scope: effectiveScope,
      windowFrom,
      windowTo: today,
      monthlyPaidUsd,
      paidUsd,
      usageCostUsd,
      valueMultiple,
      formattedMultiple,
      positiveRoi,
      topUpProjection,
      entryCount: entries.length,
    };
    providers.push(row);
    byProvider[provider] = row;
  }

  const fleetValueMultiple =
    pairedPaidUsd > 0 && pairedUsageCostUsd > 0 ? pairedUsageCostUsd / pairedPaidUsd : null;
  const fleetPositiveRoi = fleetValueMultiple !== null && fleetValueMultiple >= 1.0;

  return {
    scope: effectiveScope,
    asOf: today,
    windowFrom:
      effectiveScope === "rolling_30d"
        ? rollingWindowFrom
        : effectiveScope === "year"
          ? yearStart
          : `${today.slice(0, 7)}-01`,
    windowTo: today,
    providers,
    byProvider,
    totals: {
      totalPaidUsd,
      totalUsageCostUsd,
      pairedPaidUsd,
      pairedUsageCostUsd,
      valueMultiple: fleetValueMultiple,
      formattedMultiple: fleetValueMultiple !== null ? `${fleetValueMultiple.toFixed(1)}×` : null,
      positiveRoi: fleetPositiveRoi,
      excludedProviders,
    },
  };
}

// ============================================================================
// Zero-Typing Auto-Inferred Subscription Prices
// ============================================================================

const EXPLICIT_PLAN_PRICE_PREFIX_RE =
  /(?:(?<![A-Za-z])(US\$|HK\$|S\$|JP[¥￥]|CN[¥￥]|USD|CNY|RMB|JPY|SGD|HKD|EUR|GBP)|([$¥￥€£]))\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*\/\s*(years?|yrs?\.?|年|months?|mos?\.?|月)(?![A-Za-z])/i;

const EXPLICIT_PLAN_PRICE_SUFFIX_RE =
  /(?<![A-Za-z0-9.])(\d+(?:,\d{3})*(?:\.\d+)?)\s*(USD|CNY|RMB|JPY|SGD|HKD|EUR|GBP|元)\s*\/\s*(years?|yrs?\.?|年|months?|mos?\.?|月)(?![A-Za-z])/i;

function resolveExplicitCurrency(rawToken) {
  const token = String(rawToken || "")
    .trim()
    .toUpperCase()
    .replace("￥", "¥");
  if (token === "US$" || token === "$" || token === "USD") return "USD";
  if (token === "JP¥" || token === "JPY") return "JPY";
  if (token === "S$" || token === "SGD") return "SGD";
  if (token === "HK$" || token === "HKD") return "HKD";
  if (token === "¥" || token === "CN¥" || token === "RMB" || token === "CNY" || token === "元") {
    return "CNY";
  }
  if (token === "€" || token === "EUR") return "EUR";
  if (token === "£" || token === "GBP") return "GBP";
  return null;
}

function resolveExplicitInterval(rawInterval) {
  const unit = String(rawInterval || "").trim().toLowerCase();
  if (unit.startsWith("yr") || unit.startsWith("year") || unit === "年") {
    return "year";
  }
  return "month";
}

/**
 * Rule A — Extracts an explicit recurring subscription price embedded in a
 * provider's `plan` string (e.g. "$20/月", "$100/月", "¥99/mo", "S$30/mo",
 * "JP¥3000/mo", "$200/yr"). Returns null when no positive recurring price is found.
 */
export function parseExplicitPlanPrice(planText) {
  if (typeof planText !== "string") return null;
  const trimmed = planText.trim();
  if (!trimmed) return null;

  let rawCurrency = null;
  let rawAmount = null;
  let rawInterval = null;

  const prefixMatch = EXPLICIT_PLAN_PRICE_PREFIX_RE.exec(trimmed);
  if (prefixMatch) {
    rawCurrency = prefixMatch[1] || prefixMatch[2];
    rawAmount = prefixMatch[3];
    rawInterval = prefixMatch[4];
  } else {
    const suffixMatch = EXPLICIT_PLAN_PRICE_SUFFIX_RE.exec(trimmed);
    if (suffixMatch) {
      rawAmount = suffixMatch[1];
      rawCurrency = suffixMatch[2];
      rawInterval = suffixMatch[3];
    }
  }

  if (!rawCurrency || !rawAmount || !rawInterval) return null;
  const currency = resolveExplicitCurrency(rawCurrency);
  if (!currency) return null;
  const amount = Number(rawAmount.replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const amountMinor = Math.round(amount * 100);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;

  return {
    currency,
    amountMinor,
    interval: resolveExplicitInterval(rawInterval),
    intervalCount: 1,
  };
}

function planHasToken(planLower, pattern) {
  return new RegExp(`(?:^|[^a-z0-9])${pattern}(?:$|[^a-z0-9])`, "i").test(planLower);
}

function catalogPreset(id, label, currency, amount) {
  return Object.freeze({
    id,
    label,
    currency,
    amountMinor: Math.round(amount * 100),
    interval: "month",
  });
}

/**
 * Single-source-of-truth official subscription tier presets for all supported
 * providers. Exposed via GET/POST `/api/subscriptions` as `catalogPresets`
 * and reused by Rule B auto-inference so UI pickers and payback stay in sync.
 */
export const OFFICIAL_PLAN_PRESETS = Object.freeze({
  codex: Object.freeze([
    catalogPreset("codex-go", "Go", "USD", 8),
    catalogPreset("codex-plus", "Plus", "USD", 20),
    catalogPreset("codex-team", "Team", "USD", 30),
    catalogPreset("codex-pro-lite", "Pro Lite", "USD", 100),
    catalogPreset("codex-pro", "Pro", "USD", 200),
  ]),
  claude: Object.freeze([
    catalogPreset("claude-pro", "Pro", "USD", 20),
    catalogPreset("claude-team", "Team", "USD", 30),
    catalogPreset("claude-max-5x", "Max 5x", "USD", 100),
    catalogPreset("claude-max-20x", "Max 20x", "USD", 200),
  ]),
  antigravity: Object.freeze([
    catalogPreset("antigravity-ai-pro", "AI Pro", "USD", 20),
    catalogPreset("antigravity-ai-ultra", "AI Ultra", "USD", 100),
    catalogPreset("antigravity-ai-ultra-full", "AI Ultra Full", "USD", 250),
  ]),
  kimi: Object.freeze([
    catalogPreset("kimi-andante", "Andante", "CNY", 49),
    catalogPreset("kimi-moderato", "Moderato", "CNY", 99),
    catalogPreset("kimi-allegretto", "Allegretto", "CNY", 199),
    catalogPreset("kimi-adagio", "Adagio", "CNY", 399),
    catalogPreset("kimi-max", "Max", "CNY", 699),
  ]),
  "github-copilot": Object.freeze([
    catalogPreset("github-copilot-pro", "Pro", "USD", 10),
    catalogPreset("github-copilot-business", "Business", "USD", 19),
    catalogPreset("github-copilot-pro-plus", "Pro+", "USD", 39),
    catalogPreset("github-copilot-enterprise", "Enterprise", "USD", 39),
  ]),
  grok: Object.freeze([
    catalogPreset("grok-supergrok", "SuperGrok", "USD", 30),
    catalogPreset("grok-supergrok-heavy", "SuperGrok Heavy", "USD", 300),
  ]),
  zai: Object.freeze([
    catalogPreset("zai-lite-cn", "Lite CN", "CNY", 20),
    catalogPreset("zai-pro-cn", "Pro CN", "CNY", 100),
    catalogPreset("zai-max-cn", "Max CN", "CNY", 200),
    catalogPreset("zai-lite-global", "Lite Global", "USD", 3),
    catalogPreset("zai-pro-global", "Pro Global", "USD", 15),
    catalogPreset("zai-max-global", "Max Global", "USD", 30),
  ]),
  minimax: Object.freeze([
    catalogPreset("minimax-starter", "Starter", "CNY", 29),
    catalogPreset("minimax-plus", "Plus", "CNY", 69),
    catalogPreset("minimax-max", "Max", "CNY", 169),
  ]),
  "opencode-go": Object.freeze([
    catalogPreset("opencode-go-go", "Go", "USD", 10),
  ]),
  volcengine: Object.freeze([
    catalogPreset("volcengine-ark-coding-lite", "Ark Coding Lite", "CNY", 40),
    catalogPreset("volcengine-ark-coding-pro", "Ark Coding Pro", "CNY", 200),
  ]),
  alibaba: Object.freeze([
    catalogPreset("alibaba-bailian-coding-lite", "Bailian Coding Lite", "CNY", 40),
    catalogPreset("alibaba-bailian-coding-pro", "Bailian Coding Pro", "CNY", 200),
  ]),
});

function presetPrice(provider, presetId) {
  const preset = OFFICIAL_PLAN_PRESETS[provider]?.find((item) => item.id === presetId);
  if (!preset) return null;
  return {
    currency: preset.currency,
    amountMinor: preset.amountMinor,
    interval: preset.interval,
    intervalCount: 1,
  };
}

/**
 * Rule B — Maps well-known vendor subscription tier names to standard list prices
 * when the provider card is ready, non-prepaid, and lacks an explicit price in `plan`.
 */
function inferCatalogPlanPrice(baseProvider, provider) {
  if (typeof provider.plan !== "string") return null;
  const planLower = provider.plan.trim().toLowerCase();
  if (!planLower) return null;

  switch (baseProvider) {
    case "codex":
      if (planHasToken(planLower, "plus")) return presetPrice("codex", "codex-plus");
      if (planHasToken(planLower, "team|business")) return presetPrice("codex", "codex-team");
      // Match Pro Lite / ProLite BEFORE generic Pro so it isn't mispriced as $200/mo.
      if (/(?:^|[^a-z0-9])pro[\s_-]*lite(?:$|[^a-z0-9])/i.test(planLower)) {
        return presetPrice("codex", "codex-pro-lite");
      }
      if (planHasToken(planLower, "pro")) return presetPrice("codex", "codex-pro");
      if (planHasToken(planLower, "go")) return presetPrice("codex", "codex-go");
      return null;

    case "claude":
      if (/(?:^|[^a-z0-9])max[\s_-]*20x(?:$|[^a-z0-9])/i.test(planLower)) {
        return presetPrice("claude", "claude-max-20x");
      }
      if (/(?:^|[^a-z0-9])max(?:[\s_-]*5x)?(?:$|[^a-z0-9])/i.test(planLower)) {
        return presetPrice("claude", "claude-max-5x");
      }
      if (planHasToken(planLower, "team")) return presetPrice("claude", "claude-team");
      if (planHasToken(planLower, "pro")) return presetPrice("claude", "claude-pro");
      return null;

    case "antigravity":
      if (planHasToken(planLower, "ultra")) return presetPrice("antigravity", "antigravity-ai-ultra-full");
      if (planHasToken(planLower, "pro")) return presetPrice("antigravity", "antigravity-ai-pro");
      return null;

    case "kimi":
      if (planHasToken(planLower, "andante")) return presetPrice("kimi", "kimi-andante");
      if (planHasToken(planLower, "moderato")) return presetPrice("kimi", "kimi-moderato");
      if (planHasToken(planLower, "allegretto")) return presetPrice("kimi", "kimi-allegretto");
      if (planHasToken(planLower, "adagio")) return presetPrice("kimi", "kimi-adagio");
      if (planHasToken(planLower, "max")) return presetPrice("kimi", "kimi-max");
      if (planHasToken(planLower, "pro")) return presetPrice("kimi", "kimi-moderato");
      return null;

    case "github-copilot":
      if (
        /(?:^|[^a-z0-9])pro\s*\+(?:$|[^a-z0-9+])/i.test(planLower) ||
        /(?:^|[^a-z0-9])pro[\s_-]+plus(?:$|[^a-z0-9])/i.test(planLower)
      ) {
        return presetPrice("github-copilot", "github-copilot-pro-plus");
      }
      if (planHasToken(planLower, "enterprise")) return presetPrice("github-copilot", "github-copilot-enterprise");
      if (planHasToken(planLower, "business")) return presetPrice("github-copilot", "github-copilot-business");
      if (planHasToken(planLower, "pro|individual")) return presetPrice("github-copilot", "github-copilot-pro");
      return null;

    case "opencode-go":
      if (planHasToken(planLower, "go|pro")) return presetPrice("opencode-go", "opencode-go-go");
      return null;

    case "grok":
      if (planHasToken(planLower, "heavy")) return presetPrice("grok", "grok-supergrok-heavy");
      if (planHasToken(planLower, "supergrok|pro")) return presetPrice("grok", "grok-supergrok");
      return null;

    case "zai": {
      const meta = `${provider.source ?? ""} ${provider.host ?? ""} ${provider.region ?? ""}`.toLowerCase();
      const isGlobal =
        !meta.includes("bigmodel") &&
        !/\bcn\b|china/.test(meta) &&
        (meta.includes("api.z.ai") || /\bglobal\b/.test(meta) || meta.includes("z.ai coding plan"));
      if (planHasToken(planLower, "max")) {
        return isGlobal ? presetPrice("zai", "zai-max-global") : presetPrice("zai", "zai-max-cn");
      }
      if (planHasToken(planLower, "pro")) {
        return isGlobal ? presetPrice("zai", "zai-pro-global") : presetPrice("zai", "zai-pro-cn");
      }
      if (planHasToken(planLower, "lite")) {
        return isGlobal ? presetPrice("zai", "zai-lite-global") : presetPrice("zai", "zai-lite-cn");
      }
      return null;
    }

    case "minimax":
      if (planHasToken(planLower, "max")) return presetPrice("minimax", "minimax-max");
      if (planHasToken(planLower, "plus")) return presetPrice("minimax", "minimax-plus");
      if (planHasToken(planLower, "starter")) return presetPrice("minimax", "minimax-starter");
      return null;

    default:
      return null;
  }
}

/**
 * Automatically infers subscription entries from live provider cards so plan
 * payback works with zero manual typing. User manual entries always suppress
 * auto-inference for the same normalized provider.
 */
export function inferSubscriptionsFromProviders(
  providers,
  { manualEntries = [], now = Date.now() } = {},
) {
  if (!Array.isArray(providers) || providers.length === 0) return [];

  const manualProviders = new Set();
  if (Array.isArray(manualEntries)) {
    for (const entry of manualEntries) {
      if (!entry || typeof entry !== "object") continue;
      const normalized = normalizeLimitProvider(entry.provider);
      if (normalized) manualProviders.add(normalized);
    }
  }

  const firstOfCurrentMonth = `${toLocalCalendarDate(now).slice(0, 7)}-01`;
  const seenProviderIds = new Set();
  const inferred = [];

  for (const provider of providers) {
    if (!provider || typeof provider !== "object") continue;
    const rawId = typeof provider.id === "string" ? provider.id.trim() : "";
    if (!rawId || seenProviderIds.has(rawId)) continue;
    seenProviderIds.add(rawId);

    // Claude Fable is a separate quota view inside an existing Claude plan, never a second bill.
    const rawBase = rawId.toLowerCase().split("--")[0].trim();
    if (rawBase === "claude-fable") continue;

    if (provider.billing === "prepaid") continue;
    if (provider.state !== undefined && provider.state !== "ready") continue;

    const baseProvider = normalizeLimitProvider(rawId);
    if (!baseProvider || manualProviders.has(baseProvider)) continue;

    // Rule A runs first (explicit numeric price in provider.plan).
    let price = parseExplicitPlanPrice(provider.plan);
    // Rule B runs only for ready, non-prepaid providers without an explicit price.
    if (!price && provider.state === "ready") {
      price = inferCatalogPlanPrice(baseProvider, provider);
    }
    if (!price) continue;

    const providerName =
      typeof provider.name === "string" && provider.name.trim()
        ? provider.name.trim()
        : baseProvider;
    const planLabel = typeof provider.plan === "string" ? provider.plan.trim() : "";
    const label = (planLabel ? `${providerName} · ${planLabel}` : providerName).slice(0, 120);

    inferred.push({
      id: `auto:${rawId}`,
      provider: baseProvider,
      label,
      kind: "subscription",
      currency: price.currency,
      amountMinor: price.amountMinor,
      interval: price.interval,
      intervalCount: price.intervalCount,
      startDate: firstOfCurrentMonth,
      active: true,
      source: "auto",
      periods: [
        {
          startDate: firstOfCurrentMonth,
          endDate: null,
          amountMinor: price.amountMinor,
          currency: price.currency,
          interval: price.interval,
          intervalCount: price.intervalCount,
        },
      ],
    });
  }

  return inferred;
}
