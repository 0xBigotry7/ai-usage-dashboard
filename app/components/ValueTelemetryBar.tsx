"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { type AllDevices, type DevicesPeriod, devicesExplanation, devicesMonthName, devicesPeriodText, parseAllDevices } from "../../lib/all-devices";
import { formatTokens } from "../../lib/format";
import { getLocalCollectorUrl } from "../../lib/usage-load";

const CURRENCY_STORAGE_KEY = "dashboard.costCurrency";
const SCOPE_STORAGE_KEY = "dashboard.costScope";
const CURRENCY_OPTIONS = ["USD", "CNY", "JPY", "SGD", "HKD", "EUR", "GBP"] as const;
type DisplayCurrency = (typeof CURRENCY_OPTIONS)[number];
type CostScope = "all" | "local";

const EXPORT_OPTIONS = [
  { format: "json", label: "Export JSON", fileName: "burnrings-export.json" },
  {
    format: "snapshot-csv",
    label: "Export Snapshot CSV",
    fileName: "burnrings-snapshot.csv",
  },
  {
    format: "daily-csv",
    label: "Export Daily CSV",
    fileName: "burnrings-daily.csv",
  },
  {
    format: "daily-models-csv",
    label: "Export Daily Models CSV",
    fileName: "burnrings-daily-models.csv",
  },
] as const;

type ExportFormat = (typeof EXPORT_OPTIONS)[number]["format"];

interface CostPeriodMetrics {
  apiEquivalentUsd: number;
  apiEquivalentDisplay: string;
  grossCacheSavingsUsd: number;
  netCacheSavingsUsd: number;
  netCacheSavingsDisplay: string;
  cacheHitRate?: number | null;
  totalTokens: number;
}

interface PaybackSummary {
  scope?: string;
  windowDays?: number;
  includesCloudDevices?: boolean;
  deviceCount?: number;
  monthlyPaidUsd: number;
  monthlyUsageUsd: number;
  valueMultiple?: number | null;
  positiveRoi: boolean;
  local?: PaybackSummary | null;
}

interface BurnRateSnapshot {
  tokensPerMinute: number;
  outputTokensPerSecond: number;
  idle: boolean;
  basis: string;
}

interface CostSummaryPayload {
  generatedAt: string;
  currency: string;
  currencySymbol: string;
  rate: number;
  today: CostPeriodMetrics;
  weekly: CostPeriodMetrics;
  payback: PaybackSummary;
  allDevices: AllDevices | null;
  burnRate: BurnRateSnapshot;
}

interface FleetDeviceEntry {
  deviceId: string;
  hostname: string;
  stale: boolean;
  todayTokens: number;
}

interface FleetSummaryPayload {
  devices: FleetDeviceEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisplayCurrency(raw: string | null): raw is DisplayCurrency {
  return Boolean(
    raw && (CURRENCY_OPTIONS as readonly string[]).includes(raw.toUpperCase()),
  );
}

function isCostPeriod(value: unknown): value is CostPeriodMetrics {
  return (
    isRecord(value) &&
    typeof value.apiEquivalentDisplay === "string" &&
    typeof value.netCacheSavingsDisplay === "string" &&
    typeof value.apiEquivalentUsd === "number" &&
    typeof value.netCacheSavingsUsd === "number"
  );
}

function parsePayback(raw: unknown): PaybackSummary {
  const paybackRaw = isRecord(raw) ? raw : {};
  return {
    scope: typeof paybackRaw.scope === "string" ? paybackRaw.scope : undefined,
    windowDays:
      typeof paybackRaw.windowDays === "number" && Number.isFinite(paybackRaw.windowDays)
        ? paybackRaw.windowDays
        : undefined,
    includesCloudDevices: paybackRaw.includesCloudDevices === true,
    deviceCount:
      typeof paybackRaw.deviceCount === "number" && Number.isFinite(paybackRaw.deviceCount)
        ? paybackRaw.deviceCount
        : undefined,
    monthlyPaidUsd:
      typeof paybackRaw.monthlyPaidUsd === "number" &&
      Number.isFinite(paybackRaw.monthlyPaidUsd)
        ? paybackRaw.monthlyPaidUsd
        : 0,
    monthlyUsageUsd:
      typeof paybackRaw.monthlyUsageUsd === "number" &&
      Number.isFinite(paybackRaw.monthlyUsageUsd)
        ? paybackRaw.monthlyUsageUsd
        : 0,
    valueMultiple:
      typeof paybackRaw.valueMultiple === "number" &&
      Number.isFinite(paybackRaw.valueMultiple)
        ? paybackRaw.valueMultiple
        : null,
    positiveRoi: paybackRaw.positiveRoi === true,
    local: isRecord(paybackRaw.local) ? parsePayback(paybackRaw.local) : null,
  };
}

function devicesPeriodToCostMetrics(
  period: DevicesPeriod,
  currency: string,
  symbol: string,
  rate: number,
): CostPeriodMetrics {
  const netCache = period.netCacheSavingsUsd ?? 0;
  return {
    apiEquivalentUsd: period.apiEquivalentUsd,
    apiEquivalentDisplay:
      period.display || (period.unpriced ? "—" : formatMoney(period.apiEquivalentUsd * rate, currency, symbol)),
    grossCacheSavingsUsd: period.grossCacheSavingsUsd ?? netCache,
    netCacheSavingsUsd: netCache,
    netCacheSavingsDisplay:
      period.netCacheSavingsDisplay ?? formatMoney(netCache * rate, currency, symbol),
    cacheHitRate: period.cacheHitRate ?? null,
    totalTokens: period.totalTokens,
  };
}

function parseCostPayload(value: unknown): CostSummaryPayload | null {
  if (!isRecord(value) || !isCostPeriod(value.today) || !isCostPeriod(value.weekly)) {
    return null;
  }
  const burnRaw = isRecord(value.burnRate) ? value.burnRate : {};
  return {
    generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : "",
    currency: typeof value.currency === "string" ? value.currency : "USD",
    currencySymbol:
      typeof value.currencySymbol === "string" ? value.currencySymbol : "$",
    rate:
      typeof value.rate === "number" && Number.isFinite(value.rate) && value.rate > 0
        ? value.rate
        : 1,
    today: value.today,
    weekly: value.weekly,
    payback: parsePayback(value.payback),
    allDevices: parseAllDevices(value.allDevices),
    burnRate: {
      tokensPerMinute:
        typeof burnRaw.tokensPerMinute === "number" &&
        Number.isFinite(burnRaw.tokensPerMinute)
          ? burnRaw.tokensPerMinute
          : 0,
      outputTokensPerSecond:
        typeof burnRaw.outputTokensPerSecond === "number" &&
        Number.isFinite(burnRaw.outputTokensPerSecond)
          ? burnRaw.outputTokensPerSecond
          : 0,
      idle: burnRaw.idle !== false,
      basis: typeof burnRaw.basis === "string" ? burnRaw.basis : "idle",
    },
  };
}

function parseFleetPayload(value: unknown): FleetSummaryPayload | null {
  if (!isRecord(value) || !Array.isArray(value.devices)) return null;
  const devices: FleetDeviceEntry[] = [];
  for (const item of value.devices) {
    if (!isRecord(item) || typeof item.deviceId !== "string") continue;
    devices.push({
      deviceId: item.deviceId,
      hostname:
        typeof item.hostname === "string" && item.hostname.trim()
          ? item.hostname
          : item.deviceId,
      stale: item.stale === true,
      todayTokens:
        typeof item.todayTokens === "number" && Number.isFinite(item.todayTokens)
          ? item.todayTokens
          : 0,
    });
  }
  return { devices };
}

function formatMoney(amount: number, currency: string, symbol: string): string {
  if (!Number.isFinite(amount)) return "—";
  const decimals = currency === "JPY" || currency === "KRW" ? 0 : 2;
  const safe = Math.max(0, amount);
  return `${symbol}${safe.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function formatPayback(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value >= 100 ? `${Math.round(value)}×` : `${value.toFixed(1)}×`;
}

function isLoopbackPage(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1"
  );
}

/**
 * Compact value, prompt-cache savings, plan payback, live burn rate, and
 * export strip fed by the local collector. Silently hidden on hosted pages or
 * whenever `/api/cost` is unavailable.
 */
export const ValueTelemetryBar = memo(function ValueTelemetryBar({
  hosted,
  refreshKey,
}: {
  hosted: boolean;
  refreshKey?: string | null;
}) {
  const [currency, setCurrency] = useState<DisplayCurrency>("USD");
  const [currencyReady, setCurrencyReady] = useState(false);
  const [period, setPeriod] = useState<"today" | "weekly">("today");
  const [costScope, setCostScope] = useState<CostScope>("all");
  const [cost, setCost] = useState<CostSummaryPayload | null>(null);
  const [fleet, setFleet] = useState<FleetSummaryPayload | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const stored = localStorage.getItem(CURRENCY_STORAGE_KEY);
        if (isDisplayCurrency(stored)) {
          setCurrency(stored.toUpperCase() as DisplayCurrency);
        }
        if (localStorage.getItem(SCOPE_STORAGE_KEY) === "local") {
          setCostScope("local");
        }
      } catch {
        /* Storage unavailable; default to USD / all devices. */
      }
      setCurrencyReady(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (hosted || !currencyReady || !isLoopbackPage()) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    const apiBase = getLocalCollectorUrl();

    void (async () => {
      try {
        const response = await fetch(
          `${apiBase}/api/cost?currency=${encodeURIComponent(currency)}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (!response.ok) return;
        const parsed = parseCostPayload(await response.json());
        if (parsed && !controller.signal.aborted) {
          setCost(parsed);
        }
      } catch {
        /* Local collector older or unreachable: keep hidden gracefully. */
      } finally {
        window.clearTimeout(timeout);
      }
    })();

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [hosted, currency, currencyReady, refreshKey]);

  useEffect(() => {
    if (hosted || !isLoopbackPage()) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    const apiBase = getLocalCollectorUrl();

    void (async () => {
      try {
        const response = await fetch(`${apiBase}/api/fleet/summary`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) return;
        const parsed = parseFleetPayload(await response.json());
        if (parsed && !controller.signal.aborted) {
          setFleet(parsed);
        }
      } catch {
        /* Optional fleet endpoint. */
      } finally {
        window.clearTimeout(timeout);
      }
    })();

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [hosted, refreshKey]);

  useEffect(() => {
    if (!exportOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        exportMenuRef.current &&
        !exportMenuRef.current.contains(event.target as Node)
      ) {
        setExportOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExportOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [exportOpen]);

  useEffect(() => {
    return () => {
      if (exportTimerRef.current !== null) {
        window.clearTimeout(exportTimerRef.current);
      }
    };
  }, []);

  const chooseCurrency = useCallback((next: DisplayCurrency) => {
    setCurrency(next);
    try {
      localStorage.setItem(CURRENCY_STORAGE_KEY, next);
    } catch {
      /* Session-only currency preference. */
    }
  }, []);

  const showExportNote = useCallback((message: string) => {
    if (exportTimerRef.current !== null) {
      window.clearTimeout(exportTimerRef.current);
    }
    setExportNote(message);
    exportTimerRef.current = window.setTimeout(() => {
      exportTimerRef.current = null;
      setExportNote(null);
    }, 2600);
  }, []);

  const triggerExport = useCallback(
    async (format: ExportFormat, fileName: string) => {
      setExportOpen(false);
      const apiBase = getLocalCollectorUrl();
      const url = `${apiBase}/api/export?format=${encodeURIComponent(format)}`;
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = fileName;
        anchor.rel = "noopener";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        showExportNote(`Saved ${fileName}`);
      } catch {
        showExportNote("Export unavailable");
      }
    },
    [showExportNote],
  );

  if (hosted || !cost) return null;

  const canToggleScope = Boolean(cost.allDevices);
  const showingAllDevices = canToggleScope && costScope !== "local";
  const effectiveToday =
    showingAllDevices && cost.allDevices
      ? devicesPeriodToCostMetrics(cost.allDevices.today, cost.currency, cost.currencySymbol, cost.rate)
      : cost.today;
  const effectiveWeekly =
    showingAllDevices && cost.allDevices?.weekly
      ? devicesPeriodToCostMetrics(cost.allDevices.weekly, cost.currency, cost.currencySymbol, cost.rate)
      : cost.weekly;
  const activePayback =
    !showingAllDevices && cost.payback.local ? cost.payback.local : cost.payback;

  const active = period === "today" ? effectiveToday : effectiveWeekly;
  const secondary = period === "today" ? effectiveWeekly : effectiveToday;
  const hasCache =
    (typeof active.cacheHitRate === "number" &&
      Number.isFinite(active.cacheHitRate)) ||
    active.netCacheSavingsUsd > 0;
  const cacheHitPercent =
    typeof active.cacheHitRate === "number" &&
    Number.isFinite(active.cacheHitRate) &&
    active.cacheHitRate >= 0.01
      ? `${Math.round(Math.min(1, Math.max(0, active.cacheHitRate)) * 100)}% hit`
      : null;

  const paybackMultiple = formatPayback(activePayback.valueMultiple);
  const hasPayback = activePayback.monthlyPaidUsd > 0 && paybackMultiple !== null;
  const usageDisplay = formatMoney(
    activePayback.monthlyUsageUsd * cost.rate,
    cost.currency,
    cost.currencySymbol,
  );
  const paidDisplay = formatMoney(
    activePayback.monthlyPaidUsd * cost.rate,
    cost.currency,
    cost.currencySymbol,
  );
  const isRolling30d =
    activePayback.windowDays === 30 ||
    activePayback.scope === "local_rolling_30d" ||
    activePayback.scope === "all_devices_rolling_30d";
  const selectScope = (next: CostScope) => {
    setCostScope(next);
    try {
      window.localStorage.setItem(SCOPE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota / privacy mode restrictions.
    }
  };

  const burnActive =
    !cost.burnRate.idle && cost.burnRate.tokensPerMinute > 0;
  const fleetDevices = fleet?.devices ?? [];
  const fleetTitle = fleetDevices
    .map((device) => `${device.hostname}${device.stale ? " (stale)" : ""}`)
    .join(" · ");

  return (
    <section
      className="value-telemetry"
      aria-label="API value, cache savings, payback, and live burn rate"
    >
      <header className="value-telemetry__header">
        <div className="value-telemetry__heading">
          <span className="eyebrow">Value &amp; efficiency</span>
          <div
            className="value-telemetry__period"
            role="group"
            aria-label="Cost summary period"
          >
            <button
              type="button"
              className={period === "today" ? "is-active" : undefined}
              aria-pressed={period === "today"}
              onClick={() => setPeriod("today")}
            >
              Today
            </button>
            <button
              type="button"
              className={period === "weekly" ? "is-active" : undefined}
              aria-pressed={period === "weekly"}
              onClick={() => setPeriod("weekly")}
            >
              7d
            </button>
          </div>
          {canToggleScope ? (
            <div
              className="value-telemetry__period"
              role="group"
              aria-label="Device scope"
            >
              <button
                type="button"
                className={showingAllDevices ? "is-active" : undefined}
                aria-pressed={showingAllDevices}
                onClick={() => selectScope("all")}
              >
                All devices
              </button>
              <button
                type="button"
                className={!showingAllDevices ? "is-active" : undefined}
                aria-pressed={!showingAllDevices}
                onClick={() => selectScope("local")}
              >
                This computer
              </button>
            </div>
          ) : null}
          {fleetDevices.length > 1 ? (
            <span className="value-telemetry__fleet" title={fleetTitle}>
              <i
                className={
                  fleetDevices.some((device) => !device.stale)
                    ? "is-live"
                    : "is-stale"
                }
                aria-hidden="true"
              />
              {fleetDevices.length} machines
            </span>
          ) : null}
        </div>

        <div className="value-telemetry__controls">
          {exportNote ? (
            <span className="value-telemetry__status" role="status">
              {exportNote}
            </span>
          ) : null}

          <label className="value-telemetry__currency">
            <span className="visually-hidden">Display currency</span>
            <select
              aria-label="Display currency"
              value={currency}
              onChange={(event) => {
                const value = event.target.value;
                if (isDisplayCurrency(value)) {
                  chooseCurrency(value);
                }
              }}
            >
              {CURRENCY_OPTIONS.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </label>

          <div className="value-telemetry__export" ref={exportMenuRef}>
            <button
              type="button"
              className="value-telemetry__export-btn"
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((open) => !open)}
            >
              Export
              <span aria-hidden="true">▾</span>
            </button>
            {exportOpen ? (
              <div
                className="value-telemetry__export-menu"
                role="menu"
                aria-label="Export usage data"
              >
                {EXPORT_OPTIONS.map((option) => (
                  <button
                    key={option.format}
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      void triggerExport(option.format, option.fileName)
                    }
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <div className="value-telemetry__grid">
        <article className="value-telemetry__tile value-telemetry__tile--value">
          <div className="value-telemetry__tile-head">
            <span>API equivalent</span>
          </div>
          <strong>{active.apiEquivalentDisplay}</strong>
          <small>
            {period === "today"
              ? `Today · 7d ${secondary.apiEquivalentDisplay}`
              : `Last 7 days · Today ${secondary.apiEquivalentDisplay}`}
          </small>
        </article>

        <article className="value-telemetry__tile value-telemetry__tile--cache">
          <div className="value-telemetry__tile-head">
            <span>Cache saved</span>
            {cacheHitPercent ? (
              <em className="value-telemetry__pill value-telemetry__pill--cache">
                {cacheHitPercent}
              </em>
            ) : null}
          </div>
          <strong className={hasCache ? undefined : "is-muted"}>
            {hasCache ? active.netCacheSavingsDisplay : "—"}
          </strong>
          <small>
            {hasCache
              ? "Net prompt cache savings"
              : "No cache usage reported"}
          </small>
        </article>

        <article
          className="value-telemetry__tile value-telemetry__tile--payback"
          title={
            showingAllDevices
              ? "Rolling 30 days across all linked devices (UTC). Only plans with a known fee and priced logs count."
              : "Rolling 30 days on this device. Only plans with a known fee and priced logs count."
          }
        >
          <div className="value-telemetry__tile-head">
            <span>Plan payback</span>
          </div>
          <strong
            className={
              hasPayback
                ? activePayback.positiveRoi
                  ? "is-positive"
                  : "is-warning"
                : "is-muted"
            }
          >
            {hasPayback ? paybackMultiple : "—"}
          </strong>
          <small>
            {hasPayback
              ? isRolling30d
                ? `30d ${usageDisplay} vs ${paidDisplay}/mo`
                : `${usageDisplay} value vs ${paidDisplay}/mo`
              : "No plan with priced usage in 30d"}
          </small>
        </article>

        <article className="value-telemetry__tile value-telemetry__tile--burn">
          <div className="value-telemetry__tile-head">
            <span className="value-telemetry__burn-label">
              <i
                className={
                  burnActive
                    ? "value-telemetry__dot value-telemetry__dot--live"
                    : "value-telemetry__dot"
                }
                aria-hidden="true"
              />
              Live burn rate
            </span>
          </div>
          <strong className={burnActive ? undefined : "is-muted"}>
            {burnActive
              ? `${formatTokens(cost.burnRate.tokensPerMinute)} tok/min`
              : "Idle"}
          </strong>
          <small>
            {burnActive
              ? cost.burnRate.outputTokensPerSecond >= 0.1
                ? `${cost.burnRate.outputTokensPerSecond.toFixed(1)} tok/s output`
                : "Active session"
              : "No recent token activity"}
          </small>
        </article>
      </div>

      {cost.allDevices ? (
        <p
          className="value-telemetry__devices"
          title={devicesExplanation(cost.allDevices)}
        >
          <span>
            All your computers{cost.allDevices.paused ? " (sync paused)" : ""}
          </span>
          <span>
            Today (UTC) <strong>{devicesPeriodText(cost.allDevices.today, cost.allDevices.partial)}</strong>
          </span>
          <span>
            {cost.allDevices.rolling30d ? "Last 30 days" : devicesMonthName(cost.allDevices.utcDate)}{" "}
            <strong>
              {devicesPeriodText(
                cost.allDevices.rolling30d ?? cost.allDevices.month,
                cost.allDevices.partial,
              )}
            </strong>
          </span>
        </p>
      ) : null}
    </section>
  );
});
