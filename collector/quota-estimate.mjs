// A capacity that cannot be used is read on every cycle and reported once.
const reportedCapacities = new Set();
const MAX_REPORTED_CAPACITIES = 100;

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
    if (reportedCapacities.size < MAX_REPORTED_CAPACITIES) reportedCapacities.add(report);
    console.warn(
      `The weekly token capacity set for ${label}, "${hint}", must be a positive whole number of tokens in decimal digits. No conversion is shown.`,
    );
  }
  return null;
}

function scaledTokens(capacity, usedPercent) {
  // Use exact decimal BigInt rounding whenever the percentage is a fixed-point
  // decimal (such as tenths or hundredths): 250 tokens at 64.6% would otherwise
  // round 161.49999 down, and large safe-integer capacities would lose precision.
  const decimal = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(usedPercent));
  if (decimal) {
    const fraction = decimal[2] ?? "";
    const scaledPercent = BigInt(decimal[1] + fraction);
    const denominator = 100n * 10n ** BigInt(fraction.length);
    return Number((BigInt(capacity) * scaledPercent + denominator / 2n) / denominator);
  }
  return Math.round((capacity * usedPercent) / 100);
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
  const usedPercent = window.usedPercent === 0 ? 0 : window.usedPercent;
  const estimatedTokens = scaledTokens(normalizedCapacity, usedPercent);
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
  config = {},
) {
  // A monthly-only plan has no weekly percentage to multiply by the
  // configured weekly capacity. Its native gauge remains available.
  if (!Array.isArray(windows) || !config || typeof config !== "object") return null;
  const { id, label, capacityTokens, scopedModels = [] } = config;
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
