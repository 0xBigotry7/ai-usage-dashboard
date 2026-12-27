import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { summarizeProvidersCost } from "./pricing.mjs";
import { normalizeLimitProvider } from "./subscriptions.mjs";

export const EXPORT_FILES = Object.freeze({
  JSON: "burnrings-export.json",
  SNAPSHOT_CSV: "burnrings-snapshot.csv",
  DAILY_CSV: "burnrings-daily.csv",
  DAILY_MODELS_CSV: "burnrings-daily-models.csv",
});

export const UTF8_BOM = "\uFEFF";
export const CSV_CRLF = "\r\n";
export const DAILY_HISTORY_RETENTION_DAYS = 370;

const PERIOD_KEYS = Object.freeze(["today", "month", "allTime"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-\d{2}$/;

function finiteNonNeg(value) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function finiteOrNull(value) {
  if (value === null || value === undefined) return null;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function roundCost(value) {
  const num = finiteNonNeg(value);
  return Math.round(num * 1e6) / 1e6;
}

function formatCostCsv(value) {
  const rounded = roundCost(value);
  // Avoid scientific notation for tiny costs like 1e-7.
  return rounded === 0 ? "0" : rounded.toFixed(6).replace(/\.?0+$/, "");
}

/**
 * RFC 4180 CSV field escaping. Quotes fields containing comma, double-quote, CR, or LF.
 */
export function escapeCsvCell(value) {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return `${UTF8_BOM}${lines.join(CSV_CRLF)}${CSV_CRLF}`;
}

/**
 * Deterministic sorted-key JSON serialization used for `exportSignature` dirty checking.
 */
export function stableStringify(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return "null";
}

function sanitizeBreakdownEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { tokens: finiteNonNeg(raw), cost: 0 };
  }
  const total = finiteNonNeg(raw.tokens ?? raw.totalTokens ?? raw.total ?? 0);
  const cost = roundCost(raw.cost ?? raw.costUsd ?? 0);
  const input = finiteOrNull(raw.input ?? raw.inputTokens);
  const output = finiteOrNull(raw.output ?? raw.outputTokens);
  const cacheRead = finiteOrNull(raw.cacheRead ?? raw.cacheReadTokens ?? raw.cachedInputTokens);
  const cacheWrite = finiteOrNull(raw.cacheWrite ?? raw.cacheWriteTokens ?? raw.cacheCreationTokens);
  const out = { tokens: total, cost };
  if (input !== null) out.input = input;
  if (output !== null) out.output = output;
  if (cacheRead !== null) out.cacheRead = cacheRead;
  if (cacheWrite !== null) out.cacheWrite = cacheWrite;
  return out;
}

function sanitizeBreakdownMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  const keys = Object.keys(rawMap)
    .map((k) => k.trim())
    .filter(Boolean)
    .sort();
  for (const key of keys) {
    out[key] = sanitizeBreakdownEntry(rawMap[key]);
  }
  return out;
}

/**
 * Strips `session.title` and any non-allowlisted fields (hostnames, account keys, paths,
 * devices, limits) from a period object so exports are safe for iCloud / Obsidian Sync vaults.
 */
export function stripSessionTextFromPeriod(period) {
  if (!period || typeof period !== "object" || Array.isArray(period)) {
    return { tokens: 0, cost: 0, perClient: {}, perModel: {} };
  }

  const perClient = sanitizeBreakdownMap(period.perClient ?? period.tools ?? period.byTool);
  const perModel = sanitizeBreakdownMap(period.perModel ?? period.models ?? period.byModel);

  const tokens = finiteNonNeg(
    period.tokens ??
      period.totalTokens ??
      Object.values(perClient).reduce((sum, item) => sum + item.tokens, 0),
  );
  const cost = roundCost(
    period.cost ??
      period.costUsd ??
      Object.values(perClient).reduce((sum, item) => sum + item.cost, 0),
  );

  const sanitized = {
    tokens,
    cost,
    perClient,
    perModel,
  };

  if (Array.isArray(period.sessions)) {
    // Explicitly omit `title` (and any prompt/path/host/account text).
    sanitized.sessions = period.sessions
      .filter((s) => s && typeof s === "object")
      .map((s) => ({
        ...(typeof s.client === "string" && s.client.trim() ? { client: s.client.trim() } : {}),
        ...(typeof s.model === "string" && s.model.trim() ? { model: s.model.trim() } : {}),
        ...(typeof s.startedAt === "string" && Number.isFinite(Date.parse(s.startedAt))
          ? { startedAt: new Date(Date.parse(s.startedAt)).toISOString() }
          : {}),
        tokens: finiteNonNeg(s.tokens ?? s.totalTokens ?? 0),
        cost: roundCost(s.cost ?? s.costUsd ?? 0),
      }));
  }

  return sanitized;
}

function sanitizeDailyRows(daily, cutoffDate = null) {
  if (!Array.isArray(daily)) return [];
  const byDate = new Map();
  for (const row of daily) {
    if (!row || typeof row !== "object") continue;
    const date = typeof row.date === "string" ? row.date.trim() : "";
    if (!ISO_DATE_RE.test(date)) continue;
    if (cutoffDate && date < cutoffDate) continue;
    const perClient = sanitizeBreakdownMap(row.perClient);
    const perModel = sanitizeBreakdownMap(row.perModel);
    const tokens = finiteNonNeg(
      row.tokens ??
        row.totalTokens ??
        Object.values(perClient).reduce((sum, item) => sum + item.tokens, 0),
    );
    const cost = roundCost(
      row.cost ??
        row.costUsd ??
        Object.values(perClient).reduce((sum, item) => sum + item.cost, 0),
    );
    byDate.set(date, { date, tokens, cost, perClient, perModel });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function sanitizeMonthlyRows(monthly) {
  if (!Array.isArray(monthly)) return [];
  const byMonth = new Map();
  for (const row of monthly) {
    if (!row || typeof row !== "object") continue;
    const month = typeof row.month === "string" ? row.month.trim() : "";
    if (!ISO_MONTH_RE.test(month)) continue;
    const perClient = sanitizeBreakdownMap(row.perClient);
    const perModel = sanitizeBreakdownMap(row.perModel);
    const tokens = finiteNonNeg(
      row.tokens ??
        row.totalTokens ??
        Object.values(perClient).reduce((sum, item) => sum + item.tokens, 0),
    );
    const cost = roundCost(
      row.cost ??
        row.costUsd ??
        Object.values(perClient).reduce((sum, item) => sum + item.cost, 0),
    );
    byMonth.set(month, { month, tokens, cost, perClient, perModel });
  }
  return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
}

function computeCutoffDate(generatedAtIso, retentionDays) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return null;
  const ms = Date.parse(generatedAtIso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms - retentionDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Guards daily model token component breakdown against malformed/legacy data:
 * If `output + cacheRead + cacheWrite > total` (or explicit components exceed total),
 * sets all 4 component columns to `0` and places `total` in `unclassifiedTokens`
 * so `input_tokens` is NEVER negative.
 */
export function resolveModelComponentColumns(entry) {
  const total = Math.round(finiteNonNeg(entry?.tokens ?? entry?.totalTokens ?? entry?.total ?? 0));
  const rawInput = finiteOrNull(entry?.input ?? entry?.inputTokens);
  const rawOutput = finiteOrNull(entry?.output ?? entry?.outputTokens);
  const rawCacheRead = finiteOrNull(entry?.cacheRead ?? entry?.cacheReadTokens);
  const rawCacheWrite = finiteOrNull(entry?.cacheWrite ?? entry?.cacheWriteTokens);

  const hasAnyComponent =
    rawInput !== null || rawOutput !== null || rawCacheRead !== null || rawCacheWrite !== null;
  if (!hasAnyComponent) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      unclassifiedTokens: total,
      totalTokens: total,
    };
  }

  const output = Math.round(rawOutput ?? 0);
  const cacheRead = Math.round(rawCacheRead ?? 0);
  const cacheWrite = Math.round(rawCacheWrite ?? 0);
  const nonInputSum = output + cacheRead + cacheWrite;

  if (nonInputSum > total) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      unclassifiedTokens: total,
      totalTokens: total,
    };
  }

  if (rawInput !== null) {
    const input = Math.round(rawInput);
    const componentSum = input + nonInputSum;
    if (componentSum > total) {
      return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        unclassifiedTokens: total,
        totalTokens: total,
      };
    }
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      unclassifiedTokens: total - componentSum,
      totalTokens: total,
    };
  }

  // Legacy shape without explicit `input`: derive non-negative `input = total - (output + cacheRead + cacheWrite)`.
  return {
    inputTokens: total - nonInputSum,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    unclassifiedTokens: 0,
    totalTokens: total,
  };
}

/**
 * Computes the deterministic export signature over `{ snapshot, daily, monthly }`,
 * strictly excluding `generatedAt` and `version`.
 */
export function computeExportSignature({ snapshot, daily, monthly }) {
  return stableStringify({ snapshot, daily, monthly });
}

/**
 * Pure privacy-safe serializer producing the 4-file BurnRings export bundle.
 * Physically excludes `devices[]`, `limits`, hostnames, account keys, and strips `session.title`.
 */
export function buildExportBundle({
  snapshot = {},
  daily = [],
  monthly = [],
  version = "1.0.0",
  generatedAt = new Date().toISOString(),
  retentionDays = DAILY_HISTORY_RETENTION_DAYS,
} = {}) {
  const safeGeneratedAt =
    typeof generatedAt === "string" && Number.isFinite(Date.parse(generatedAt))
      ? new Date(Date.parse(generatedAt)).toISOString()
      : new Date().toISOString();
  const safeVersion = typeof version === "string" && version.trim() ? version.trim() : "1.0.0";

  // Allowlist ONLY today, month, allTime; physically ignore devices/limits/hostnames/accounts.
  const sanitizedSnapshot = {
    today: stripSessionTextFromPeriod(snapshot?.today),
    month: stripSessionTextFromPeriod(snapshot?.month),
    allTime: stripSessionTextFromPeriod(snapshot?.allTime),
  };

  const cutoffDate = computeCutoffDate(safeGeneratedAt, retentionDays);
  const sanitizedDaily = sanitizeDailyRows(daily, cutoffDate);
  const sanitizedMonthly = sanitizeMonthlyRows(monthly);

  const signature = computeExportSignature({
    snapshot: sanitizedSnapshot,
    daily: sanitizedDaily,
    monthly: sanitizedMonthly,
  });

  const payload = {
    generatedAt: safeGeneratedAt,
    app: { name: "burnrings", version: safeVersion },
    snapshot: sanitizedSnapshot,
    daily: sanitizedDaily,
    monthly: sanitizedMonthly,
  };

  // File 1: burnrings-export.json
  const jsonContent = `${JSON.stringify(payload, null, 2)}\n`;

  // File 2: burnrings-snapshot.csv
  const snapshotRows = [];
  for (const periodKey of PERIOD_KEYS) {
    const period = sanitizedSnapshot[periodKey];
    for (const [tool, entry] of Object.entries(period.perClient)) {
      snapshotRows.push([periodKey, "tool", tool, entry.tokens, formatCostCsv(entry.cost)]);
    }
    for (const [model, entry] of Object.entries(period.perModel)) {
      snapshotRows.push([periodKey, "model", model, entry.tokens, formatCostCsv(entry.cost)]);
    }
  }
  const snapshotCsv = buildCsv(
    ["period", "dimension", "name", "tokens", "cost_usd"],
    snapshotRows,
  );

  // File 3: burnrings-daily.csv (null when empty)
  const dailyRows = [];
  for (const day of sanitizedDaily) {
    for (const [tool, entry] of Object.entries(day.perClient)) {
      dailyRows.push([day.date, tool, entry.tokens, formatCostCsv(entry.cost)]);
    }
  }
  const dailyCsv =
    dailyRows.length > 0
      ? buildCsv(["date", "tool", "tokens", "cost_usd"], dailyRows)
      : null;

  // File 4: burnrings-daily-models.csv (null when empty, with malformed component guard)
  const dailyModelRows = [];
  for (const day of sanitizedDaily) {
    for (const [model, entry] of Object.entries(day.perModel)) {
      const cols = resolveModelComponentColumns(entry);
      dailyModelRows.push([
        day.date,
        model,
        cols.inputTokens,
        cols.outputTokens,
        cols.cacheReadTokens,
        cols.cacheWriteTokens,
        cols.unclassifiedTokens,
        cols.totalTokens,
        formatCostCsv(entry.cost),
      ]);
    }
  }
  const dailyModelsCsv =
    dailyModelRows.length > 0
      ? buildCsv(
          [
            "date",
            "model",
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_write_tokens",
            "unclassified_tokens",
            "total_tokens",
            "cost_usd",
          ],
          dailyModelRows,
        )
      : null;

  return {
    signature,
    payload,
    files: {
      [EXPORT_FILES.JSON]: jsonContent,
      [EXPORT_FILES.SNAPSHOT_CSV]: snapshotCsv,
      [EXPORT_FILES.DAILY_CSV]: dailyCsv,
      [EXPORT_FILES.DAILY_MODELS_CSV]: dailyModelsCsv,
    },
  };
}

async function writeAtomicText(filePath, content) {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
    await rename(tmp, filePath);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/**
 * Writes the 4-file export bundle atomically to `dir`.
 * - Skips all disk writes when `previousSignature === bundle.signature` (unless `force: true`).
 * - Removes stale `burnrings-daily.csv` / `burnrings-daily-models.csv` when empty (`null`).
 */
export async function writeExportBundle(
  dir,
  bundle,
  { previousSignature = null, force = false } = {},
) {
  if (!dir || typeof dir !== "string") {
    throw new Error("Export directory path is required");
  }
  if (!bundle || typeof bundle !== "object" || !bundle.files) {
    throw new Error("Valid export bundle is required");
  }

  if (!force && previousSignature && previousSignature === bundle.signature) {
    return {
      written: false,
      skipped: true,
      signature: bundle.signature,
      filesWritten: [],
      filesRemoved: [],
    };
  }

  await mkdir(dir, { recursive: true, mode: 0o700 });
  const filesWritten = [];
  const filesRemoved = [];

  for (const fileName of Object.values(EXPORT_FILES)) {
    const filePath = join(dir, fileName);
    const content = bundle.files[fileName];
    if (content === null || content === undefined) {
      try {
        await unlink(filePath);
        filesRemoved.push(fileName);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      continue;
    }
    await writeAtomicText(filePath, content);
    filesWritten.push(fileName);
  }

  return {
    written: true,
    skipped: false,
    signature: bundle.signature,
    filesWritten,
    filesRemoved,
  };
}

function addEntryToBreakdown(map, key, { tokens = 0, cost = 0, input = null, output = null, cacheRead = null, cacheWrite = null }) {
  if (!key) return;
  const existing = map[key] || { tokens: 0, cost: 0 };
  existing.tokens += finiteNonNeg(tokens);
  existing.cost = roundCost(existing.cost + finiteNonNeg(cost));
  if (input !== null) existing.input = (existing.input ?? 0) + finiteNonNeg(input);
  if (output !== null) existing.output = (existing.output ?? 0) + finiteNonNeg(output);
  if (cacheRead !== null) existing.cacheRead = (existing.cacheRead ?? 0) + finiteNonNeg(cacheRead);
  if (cacheWrite !== null) existing.cacheWrite = (existing.cacheWrite ?? 0) + finiteNonNeg(cacheWrite);
  map[key] = existing;
}

function buildDailyAndMonthlyFromHistory(historyPoints = []) {
  if (!Array.isArray(historyPoints) || historyPoints.length === 0) {
    return { daily: [], monthly: [] };
  }
  const dailyMap = new Map();
  const monthlyMap = new Map();

  for (const point of historyPoints) {
    if (!point || typeof point !== "object") continue;
    const rawDate =
      typeof point.date === "string" && ISO_DATE_RE.test(point.date)
        ? point.date
        : typeof point.capturedAt === "string" && Number.isFinite(Date.parse(point.capturedAt))
          ? new Date(Date.parse(point.capturedAt)).toISOString().slice(0, 10)
          : null;
    if (!rawDate) continue;

    // Only aggregate token/cost history rows (skip quota percentage-only points that carry no tokens/cost).
    const hasTokenData =
      point.tokens !== undefined ||
      point.totalTokens !== undefined ||
      point.costUsd !== undefined ||
      point.cost !== undefined ||
      point.perClient !== undefined ||
      point.perModel !== undefined;
    if (!hasTokenData) continue;

    const month = rawDate.slice(0, 7);
    let day = dailyMap.get(rawDate);
    if (!day) {
      day = { date: rawDate, tokens: 0, cost: 0, perClient: {}, perModel: {} };
      dailyMap.set(rawDate, day);
    }
    let mon = monthlyMap.get(month);
    if (!mon) {
      mon = { month, tokens: 0, cost: 0, perClient: {}, perModel: {} };
      monthlyMap.set(month, mon);
    }

    if (point.perClient && typeof point.perClient === "object") {
      for (const [clientKey, entry] of Object.entries(point.perClient)) {
        const cleanTool = normalizeLimitProvider(clientKey) || clientKey;
        const sanitized = sanitizeBreakdownEntry(entry);
        addEntryToBreakdown(day.perClient, cleanTool, sanitized);
        addEntryToBreakdown(mon.perClient, cleanTool, sanitized);
        day.tokens += sanitized.tokens;
        day.cost = roundCost(day.cost + sanitized.cost);
        mon.tokens += sanitized.tokens;
        mon.cost = roundCost(mon.cost + sanitized.cost);
      }
    } else if (point.tool || point.client || point.providerId) {
      const cleanTool = normalizeLimitProvider(point.tool ?? point.client ?? point.providerId);
      const tokens = finiteNonNeg(point.tokens ?? point.totalTokens ?? 0);
      const cost = roundCost(point.costUsd ?? point.cost ?? 0);
      addEntryToBreakdown(day.perClient, cleanTool, { tokens, cost });
      addEntryToBreakdown(mon.perClient, cleanTool, { tokens, cost });
      day.tokens += tokens;
      day.cost = roundCost(day.cost + cost);
      mon.tokens += tokens;
      mon.cost = roundCost(mon.cost + cost);
    }

    if (point.perModel && typeof point.perModel === "object") {
      for (const [modelKey, entry] of Object.entries(point.perModel)) {
        const sanitized = sanitizeBreakdownEntry(entry);
        addEntryToBreakdown(day.perModel, modelKey, sanitized);
        addEntryToBreakdown(mon.perModel, modelKey, sanitized);
      }
    } else if (typeof point.model === "string" && point.model.trim()) {
      const sanitized = sanitizeBreakdownEntry(point);
      addEntryToBreakdown(day.perModel, point.model.trim(), sanitized);
      addEntryToBreakdown(mon.perModel, point.model.trim(), sanitized);
    }
  }

  return {
    daily: [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    monthly: [...monthlyMap.values()].sort((a, b) => a.month.localeCompare(b.month)),
  };
}

/**
 * Generates an instant privacy-safe 4-file export bundle directly from live collector state
 * (suitable for `GET /api/export`). Strips all account suffixes, hostnames, and quota limits.
 */
export function buildExportFromCollector({
  providers = [],
  historyPoints = [],
  costSummary = null,
  version = "1.0.0",
  now = Date.now(),
  pricingOptions = {},
} = {}) {
  const safeNowMs = Number.isFinite(now) ? now : now instanceof Date ? now.getTime() : Date.now();
  const generatedAt = new Date(safeNowMs).toISOString();
  const summary = costSummary || summarizeProvidersCost(providers, pricingOptions);

  const todayPeriod = { tokens: 0, cost: 0, perClient: {}, perModel: {} };
  const monthPeriod = { tokens: 0, cost: 0, perClient: {}, perModel: {} };

  for (const prov of summary.providers || []) {
    // Roll up under provider/tool id without any `--account` suffix!
    const tool = normalizeLimitProvider(prov.id) || prov.id;
    if (prov.today && (prov.today.totalTokens > 0 || prov.today.costUsd > 0)) {
      addEntryToBreakdown(todayPeriod.perClient, tool, {
        tokens: prov.today.totalTokens,
        cost: prov.today.costUsd,
      });
      todayPeriod.tokens += prov.today.totalTokens;
      todayPeriod.cost = roundCost(todayPeriod.cost + prov.today.costUsd);
      for (const m of prov.today.models || []) {
        addEntryToBreakdown(todayPeriod.perModel, m.canonicalId || m.model, {
          tokens: m.totalTokens,
          cost: m.costUsd ?? 0,
          input: m.inputTokens,
          output: m.outputTokens,
          cacheRead: m.cacheReadTokens,
          cacheWrite: m.cacheWriteTokens,
        });
      }
    }

    if (prov.weekly && (prov.weekly.totalTokens > 0 || prov.weekly.costUsd > 0)) {
      addEntryToBreakdown(monthPeriod.perClient, tool, {
        tokens: prov.weekly.totalTokens,
        cost: prov.weekly.costUsd,
      });
      monthPeriod.tokens += prov.weekly.totalTokens;
      monthPeriod.cost = roundCost(monthPeriod.cost + prov.weekly.costUsd);
      for (const m of prov.weekly.models || []) {
        addEntryToBreakdown(monthPeriod.perModel, m.canonicalId || m.model, {
          tokens: m.totalTokens,
          cost: m.costUsd ?? 0,
          input: m.inputTokens,
          output: m.outputTokens,
          cacheRead: m.cacheReadTokens,
          cacheWrite: m.cacheWriteTokens,
        });
      }
    }
  }

  const { daily, monthly } = buildDailyAndMonthlyFromHistory(historyPoints);

  // Build allTime from monthly history if available, otherwise fall back to weekly/today totals.
  let allTimePeriod = { tokens: 0, cost: 0, perClient: {}, perModel: {} };
  if (monthly.length > 0) {
    for (const mon of monthly) {
      allTimePeriod.tokens += mon.tokens;
      allTimePeriod.cost = roundCost(allTimePeriod.cost + mon.cost);
      for (const [tool, entry] of Object.entries(mon.perClient)) {
        addEntryToBreakdown(allTimePeriod.perClient, tool, entry);
      }
      for (const [model, entry] of Object.entries(mon.perModel)) {
        addEntryToBreakdown(allTimePeriod.perModel, model, entry);
      }
    }
  } else {
    allTimePeriod = monthPeriod.tokens > 0 ? monthPeriod : todayPeriod;
  }

  return buildExportBundle({
    snapshot: {
      today: todayPeriod,
      month: monthPeriod,
      allTime: allTimePeriod,
    },
    daily,
    monthly,
    version,
    generatedAt,
  });
}
