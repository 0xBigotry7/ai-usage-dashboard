// A capacity that cannot be used is read on every cycle and reported once.
const reportedCapacities = new Set();

function configuredCapacity(value, label) {
  const raw = typeof value === "string" ? value.trim() : value;
  if (raw == null || raw === "") return null;
  const parsed = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  // Unset is the usual case and says nothing. A value that is there and is
  // not a number ("10M", "10,000,000") would silently show no conversion.
  // Keep familiar errors such as "10M" actionable without copying arbitrary
  // environment values to logs or retaining them in memory.
  const hint = typeof raw === "string" && /^[\d,._+-]{1,24}[kmb]?$/i.test(raw) ? raw : "invalid value";
  const report = `${label}: ${hint}`;
  if (!reportedCapacities.has(report)) {
    reportedCapacities.add(report);
    console.warn(
      `The weekly token capacity set for ${label}, "${hint}", must be a positive whole number of tokens in decimal digits. No conversion is shown.`,
    );
  }
  return null;
}

function estimateModel(window, { id, label, capacityTokens, countedInTotal }) {
  if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100 ||
      (window.durationSeconds != null && window.durationSeconds !== 604_800) ||
      window.id === "monthly" || window.id === "five_hour") return null;
  const normalizedCapacity = configuredCapacity(capacityTokens, label);
  // The platform's usedPercent is denominated in an internal billing unit,
  // not tokens, so multiplying it by any built-in constant yields numbers
  // that are orders of magnitude off. Only convert when the user has
  // calibrated a capacity via USAGE_HUB_*_WEEKLY_TOKEN_CAPACITY.
  if (normalizedCapacity === null) return null;
  const { usedPercent } = window;
  // The standard adapters report tenths. Use integer rounding for those
  // figures: 250 tokens at 64.6% would otherwise round 161.49999 down.
  const tenths = usedPercent * 10;
  const estimatedTokens = Number.isInteger(tenths)
    ? Number((BigInt(normalizedCapacity) * BigInt(tenths) + 500n) / 1000n)
    : Math.round((normalizedCapacity * usedPercent) / 100);
  return {
    id,
    label,
    windowId: window.id,
    usedPercent,
    capacityTokens: normalizedCapacity,
    estimatedTokens,
    countedInTotal,
  };
}

export function estimateWeeklyQuotaTokens(
  windows,
  {
    id,
    label,
    capacityTokens,
    scopedModels = [],
  },
) {
  // A monthly-only plan has no weekly percentage to multiply by the
  // configured weekly capacity. Its native gauge remains available.
  if (!Array.isArray(windows)) return null;
  const weekly = windows.find((window) => window?.id === "weekly");
  const primary = estimateModel(weekly, {
    id,
    label,
    capacityTokens,
    countedInTotal: true,
  });
  if (!primary) return null;

  const models = [
    primary,
    ...(Array.isArray(scopedModels) ? scopedModels : [])
      .filter(model => typeof model?.windowId === "string" && model.windowId !== weekly.id)
      .map((model) =>
        estimateModel(
          windows.find((window) => window?.id === model.windowId),
          {
            ...model,
            countedInTotal: false,
          },
        ),
      )
      .filter(Boolean),
  ];

  return {
    basis: "quota_percentage",
    periodId: "weekly_quota",
    scope: "calibrated_quota",
    estimated: true,
    totalTokens: primary.estimatedTokens,
    capacityTokens: primary.capacityTokens,
    usedPercent: primary.usedPercent,
    windowId: primary.windowId,
    models,
    assumption:
      "Estimated from weekly quota used-percent × subscription capacity. The capacity comes from user calibration. Separate model quotas are excluded from the total.",
  };
}
