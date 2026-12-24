// A capacity that cannot be used is read on every cycle and reported once.
const reportedCapacities = new Set();

function configuredCapacity(value, label) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  // Unset is the usual case and says nothing. A value that is there and is
  // not a number ("10M", "10,000,000") would silently show no conversion.
  const report = `${label}: ${value}`;
  if (String(value ?? "").trim() && !reportedCapacities.has(report)) {
    reportedCapacities.add(report);
    console.warn(
      `The weekly token capacity set for ${label}, "${value}", is not a positive number of tokens, written in digits only. No conversion is shown.`,
    );
  }
  return null;
}

function estimateModel(window, { id, label, capacityTokens, countedInTotal }) {
  if (!window || !Number.isFinite(window.usedPercent)) return null;
  const normalizedCapacity = configuredCapacity(capacityTokens, label);
  // The platform's usedPercent is denominated in an internal billing unit,
  // not tokens, so multiplying it by any built-in constant yields numbers
  // that are orders of magnitude off. Only convert when the user has
  // calibrated a capacity via USAGE_HUB_*_WEEKLY_TOKEN_CAPACITY.
  if (normalizedCapacity === null) return null;
  const usedPercent = Math.max(0, Math.min(100, Number(window.usedPercent)));
  return {
    id,
    label,
    windowId: window.id,
    usedPercent,
    capacityTokens: normalizedCapacity,
    estimatedTokens: Math.round((normalizedCapacity * usedPercent) / 100),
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
  const weekly = windows.find((window) => window.id === "weekly");
  const primary = estimateModel(weekly, {
    id,
    label,
    capacityTokens,
    countedInTotal: true,
  });
  if (!primary) return null;

  const models = [
    primary,
    ...scopedModels
      .map((model) =>
        estimateModel(
          windows.find((window) => window.id === model.windowId),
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
      "Estimated as weekly quota used-percent × the user-calibrated subscription capacity; that capacity is a user calibration, not an official provider token limit; separate model quotas are not double-counted in the total.",
  };
}
