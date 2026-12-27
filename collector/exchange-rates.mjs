import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SUPPORTED_CURRENCIES = Object.freeze([
  "USD",
  "CNY",
  "JPY",
  "SGD",
  "HKD",
  "EUR",
  "GBP",
  "AUD",
  "BRL",
  "CAD",
  "CHF",
  "INR",
  "KRW",
  "TRY",
  "TWD",
]);

export const CURRENCY_META = Object.freeze({
  USD: Object.freeze({ code: "USD", symbol: "$", decimals: 2 }),
  CNY: Object.freeze({ code: "CNY", symbol: "¥", decimals: 2 }),
  JPY: Object.freeze({ code: "JPY", symbol: "JP¥", decimals: 0 }),
  SGD: Object.freeze({ code: "SGD", symbol: "S$", decimals: 2 }),
  HKD: Object.freeze({ code: "HKD", symbol: "HK$", decimals: 2 }),
  EUR: Object.freeze({ code: "EUR", symbol: "€", decimals: 2 }),
  GBP: Object.freeze({ code: "GBP", symbol: "£", decimals: 2 }),
  AUD: Object.freeze({ code: "AUD", symbol: "A$", decimals: 2 }),
  BRL: Object.freeze({ code: "BRL", symbol: "R$", decimals: 2 }),
  CAD: Object.freeze({ code: "CAD", symbol: "CA$", decimals: 2 }),
  CHF: Object.freeze({ code: "CHF", symbol: "CHF ", decimals: 2 }),
  INR: Object.freeze({ code: "INR", symbol: "₹", decimals: 2 }),
  KRW: Object.freeze({ code: "KRW", symbol: "₩", decimals: 0 }),
  TRY: Object.freeze({ code: "TRY", symbol: "₺", decimals: 2 }),
  TWD: Object.freeze({ code: "TWD", symbol: "NT$", decimals: 2 }),
});

export const FLOOR_RATES = Object.freeze({
  USD: 1,
  CNY: 6.8,
  JPY: 158,
  SGD: 1.28,
  HKD: 7.8,
  EUR: 0.89,
  GBP: 0.74,
  AUD: 1.44,
  BRL: 5.51,
  CAD: 1.41,
  CHF: 0.82,
  INR: 93.62,
  KRW: 1380,
  TRY: 51.03,
  TWD: 31.5,
});

export const EXCHANGE_RATE_SOURCES = Object.freeze([
  "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json",
  "https://latest.currency-api.pages.dev/v1/currencies/usd.json",
]);

export const EXCHANGE_RATE_TIMEOUT_MS = 8_000;
export const EXCHANGE_RATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_EXCHANGE_RATE_BYTES = 1024 * 1024;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

export function todayUtc(now = Date.now()) {
  const ms = typeof now === "number" ? now : now instanceof Date ? now.getTime() : Date.now();
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return new Date(safeMs).toISOString().slice(0, 10);
}

export function normalizeCurrencyCode(code, fallback = "USD") {
  if (typeof code !== "string") return fallback;
  const upper = code.trim().toUpperCase();
  return Object.hasOwn(FLOOR_RATES, upper) ? upper : fallback;
}

export function isSupportedCurrency(code) {
  if (typeof code !== "string") return false;
  return Object.hasOwn(FLOOR_RATES, code.trim().toUpperCase());
}

function defaultCachePath(configDir = null, env = process.env) {
  const baseDir =
    typeof configDir === "string" && configDir.trim()
      ? configDir.trim()
      : join(env?.HOME || homedir(), ".usage-hub");
  return join(baseDir, "cache", "exchange-rates.json");
}

function isOfflineEnv(env = process.env) {
  return /^(?:1|true|yes|on)$/i.test(String(env?.USAGE_HUB_OFFLINE ?? "").trim());
}

/**
 * All-or-nothing validator for live or cached FX rate maps.
 * Accepts a map ONLY if EVERY supported currency has a finite rate > 0.
 */
export function validateCompleteRateTable(rawRates) {
  if (!rawRates || typeof rawRates !== "object" || Array.isArray(rawRates)) {
    return null;
  }
  const normalized = {};
  for (const code of SUPPORTED_CURRENCIES) {
    const raw = rawRates[code] ?? rawRates[code.toLowerCase()];
    const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isFinite(num) || num <= 0) {
      return null;
    }
    normalized[code] = code === "USD" ? 1 : num;
  }
  return normalized;
}

/**
 * Parses a @fawazahmed0/currency-api payload into a validated complete rate table.
 * Enforces the all-or-nothing rule across all 15 supported currencies.
 */
export function parseLiveRatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const date = typeof payload.date === "string" && ISO_DATE_RE.test(payload.date.trim())
    ? payload.date.trim()
    : null;
  const usdMap = payload.usd;
  if (!usdMap || typeof usdMap !== "object" || Array.isArray(usdMap)) {
    return null;
  }
  const rates = validateCompleteRateTable(usdMap);
  if (!rates) return null;
  return { date, rates };
}

function isCacheFresh(cache, nowMs) {
  if (!cache || typeof cache !== "object") return false;
  const validRates = validateCompleteRateTable(cache.rates);
  if (!validRates) return false;
  if (typeof cache.date === "string" && cache.date === todayUtc(nowMs)) {
    return true;
  }
  if (Number.isFinite(cache.fetchedAt)) {
    const age = nowMs - cache.fetchedAt;
    return age >= 0 && age < EXCHANGE_RATE_TTL_MS;
  }
  return false;
}

async function readCacheFile(cachePath) {
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rates = validateCompleteRateTable(parsed.rates);
    if (!rates) return null;
    return {
      date: typeof parsed.date === "string" && ISO_DATE_RE.test(parsed.date) ? parsed.date : null,
      fetchedAt: Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : null,
      sourceUrl: typeof parsed.sourceUrl === "string" ? parsed.sourceUrl : null,
      rates,
    };
  } catch {
    return null;
  }
}

async function writeCacheFileAtomic(cachePath, record) {
  const dir = dirname(cachePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(record, null, 2), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    await rename(tmp, cachePath);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function readBoundedJson(response, maxBytes = MAX_EXCHANGE_RATE_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error("Exchange rate response too large");
  }
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Exchange rate response too large");
    }
    return JSON.parse(text);
  }
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    const view = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    bytes += view.byteLength;
    if (bytes > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error("Exchange rate response too large");
    }
    text += typeof chunk === "string" ? chunk : decoder.decode(view, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

async function fetchLiveExchangeRates({
  fetchImpl = fetch,
  sources = EXCHANGE_RATE_SOURCES,
  timeoutMs = EXCHANGE_RATE_TIMEOUT_MS,
  signal = null,
} = {}) {
  for (const url of sources) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const combinedSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: combinedSignal,
      });
      if (!response?.ok) {
        await response?.body?.cancel?.().catch(() => {});
        continue;
      }
      const payload = await readBoundedJson(response);
      const parsed = parseLiveRatePayload(payload);
      if (parsed) {
        return { ...parsed, sourceUrl: url };
      }
    } catch {
      // Try next source; caller falls back cleanly to cache or floor rates.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function applyUserOverrides(baseRates, userOverrides) {
  const merged = { ...baseRates, USD: 1 };
  const overridesApplied = [];
  if (!userOverrides || typeof userOverrides !== "object" || Array.isArray(userOverrides)) {
    return { rates: merged, overridesApplied };
  }
  for (const [rawCode, rawVal] of Object.entries(userOverrides)) {
    const code = rawCode.trim().toUpperCase();
    if (!Object.hasOwn(FLOOR_RATES, code) || code === "USD") continue;
    const val = typeof rawVal === "number" ? rawVal : typeof rawVal === "string" ? Number(rawVal) : NaN;
    if (Number.isFinite(val) && val > 0) {
      merged[code] = val;
      overridesApplied.push(code);
    }
  }
  overridesApplied.sort();
  return { rates: merged, overridesApplied };
}

/**
 * Resolves FX rates with strict precedence: userOverrides > liveRates > floorRates.
 * Never throws on offline/network errors; enforces all-or-nothing cache validity.
 */
export async function getExchangeRates(options = {}) {
  const {
    now = Date.now(),
    allowNetwork = false,
    offline = false,
    forceRefresh = false,
    userOverrides = null,
    cachePath = null,
    configDir = null,
    env = process.env,
    fetchImpl = fetch,
    sources = EXCHANGE_RATE_SOURCES,
    timeoutMs = EXCHANGE_RATE_TIMEOUT_MS,
    signal = null,
  } = options;

  const nowMs = Number.isFinite(now) ? now : Date.now();
  const resolvedCachePath = cachePath || defaultCachePath(configDir, env);
  const cached = await readCacheFile(resolvedCachePath);

  if (!forceRefresh && isCacheFresh(cached, nowMs)) {
    const { rates, overridesApplied } = applyUserOverrides(cached.rates, userOverrides);
    return {
      rates,
      source: "cache",
      date: cached.date,
      fetchedAt: cached.fetchedAt,
      overridesApplied,
    };
  }

  const networkPermitted = allowNetwork === true && !offline && !isOfflineEnv(env);
  if (networkPermitted) {
    const live = await fetchLiveExchangeRates({
      fetchImpl,
      sources,
      timeoutMs,
      signal,
    });
    if (live) {
      const record = {
        date: live.date || todayUtc(nowMs),
        fetchedAt: nowMs,
        sourceUrl: live.sourceUrl,
        rates: live.rates,
      };
      try {
        await writeCacheFileAtomic(resolvedCachePath, record);
      } catch {
        // Cache persistence failure is non-fatal; still return the live rates.
      }
      const { rates, overridesApplied } = applyUserOverrides(live.rates, userOverrides);
      return {
        rates,
        source: "live",
        date: record.date,
        fetchedAt: record.fetchedAt,
        overridesApplied,
      };
    }
  }

  // If network was disabled or failed, prefer an existing valid cache over floor
  // only if it passed all-or-nothing validation; wait — expired cache may be stale,
  // so check allowStaleCache (default false to avoid silently using ancient cache
  // unless fresh; floor rates are the guaranteed offline fallback).
  if (cached && options.allowStaleCache === true) {
    const { rates, overridesApplied } = applyUserOverrides(cached.rates, userOverrides);
    return {
      rates,
      source: "stale_cache",
      date: cached.date,
      fetchedAt: cached.fetchedAt,
      overridesApplied,
    };
  }

  const { rates, overridesApplied } = applyUserOverrides(FLOOR_RATES, userOverrides);
  return {
    rates,
    source: "floor",
    date: null,
    fetchedAt: null,
    overridesApplied,
  };
}

function resolveRateTable(rates) {
  if (!rates || typeof rates !== "object") return FLOOR_RATES;
  if (rates.rates && typeof rates.rates === "object") return rates.rates;
  return rates;
}

function getRateForCurrency(currency, rates) {
  const code = normalizeCurrencyCode(currency, "USD");
  if (code === "USD") return 1;
  const table = resolveRateTable(rates);
  const candidate = table[code];
  if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
    return candidate;
  }
  return FLOOR_RATES[code];
}

export function convertUsd(usd, currency = "USD", rates = FLOOR_RATES) {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return null;
  const rate = getRateForCurrency(currency, rates);
  return round6(usd * rate);
}

export function toUsd(amount, currency = "USD", rates = FLOOR_RATES) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  const rate = getRateForCurrency(currency, rates);
  return amount / rate;
}

export function convertCurrency(amount, fromCurrency = "USD", toCurrency = "USD", rates = FLOOR_RATES) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  const from = normalizeCurrencyCode(fromCurrency, "USD");
  const to = normalizeCurrencyCode(toCurrency, "USD");
  if (from === to) return round6(amount);
  const usd = toUsd(amount, from, rates);
  if (usd === null) return null;
  return convertUsd(usd, to, rates);
}

export function formatCurrency(usd, currency = "USD", rates = FLOOR_RATES, options = {}) {
  const { nullDisplay = "—", locale = "en-US" } = options;
  if (typeof usd !== "number" || !Number.isFinite(usd)) return nullDisplay;
  const code = normalizeCurrencyCode(currency, "USD");
  const meta = CURRENCY_META[code];
  const converted = convertUsd(usd, code, rates);
  if (converted === null) return nullDisplay;

  const negative = converted < 0;
  const abs = Math.abs(converted);
  const decimals = Number.isInteger(options.decimals) ? options.decimals : meta.decimals;
  const formattedNumber = abs.toLocaleString(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const sign = negative && Number(abs.toFixed(decimals)) !== 0 ? "-" : "";
  return `${sign}${meta.symbol}${formattedNumber}`;
}
