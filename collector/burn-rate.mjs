export const TOKEN_RATE_MAX_DISPLAY_RATE = 1e12;
export const DEFAULT_ACTIVE_MS = 8_000;
export const DEFAULT_CLEAR_MS = 180_000;
export const LIVE_RATE_HISTORY_MS = 5 * 60 * 1000;
export const LIVE_RATE_MAX_POINTS = 60;

export const LIMITS_URGENCY_RELEASE_WEIGHT = 0.3;
export const LIMITS_URGENCY_SAMPLES_AHEAD = 4;
export const LIMITS_URGENCY_FLOOR_MS = 60_000;
export const LIMITS_ADAPTIVE_BASE_MS = 300_000;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function finiteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function capRate(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(TOKEN_RATE_MAX_DISPLAY_RATE, value);
}

/**
 * Computes native timed output speed (tok/s) and total burn rate (tok/min)
 * from raw additive counters (`timedTokens`, `timedOutputTokens`, `timedDurationMs`).
 */
export function computeTimedTokenRates(counters) {
  if (!counters || typeof counters !== "object") {
    return { speed: null, burn: null };
  }
  const durationMs = finiteNumber(counters.timedDurationMs, 0);
  if (durationMs <= 0) {
    return { speed: null, burn: null };
  }
  const timedTokens = Math.max(0, finiteNumber(counters.timedTokens, 0));
  const timedOutputTokens = Math.max(0, finiteNumber(counters.timedOutputTokens, 0));
  return {
    speed: capRate((timedOutputTokens * 1000) / durationMs),
    burn: capRate((timedTokens * 60_000) / durationMs),
  };
}

function normalizeCounterTriple(raw) {
  return {
    timedTokens: finiteNumber(raw?.timedTokens, 0),
    timedOutputTokens: finiteNumber(raw?.timedOutputTokens, 0),
    timedDurationMs: finiteNumber(raw?.timedDurationMs, 0),
  };
}

function normalizeModelThroughput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [model, counters] of Object.entries(raw)) {
    if (!model || !counters || typeof counters !== "object") continue;
    out[model] = normalizeCounterTriple(counters);
  }
  return out;
}

function subtractTriple(current, previous) {
  return {
    timedTokens: current.timedTokens - previous.timedTokens,
    timedOutputTokens: current.timedOutputTokens - previous.timedOutputTokens,
    timedDurationMs: current.timedDurationMs - previous.timedDurationMs,
  };
}

function hasNegativeTriple(delta) {
  return delta.timedTokens < 0 || delta.timedOutputTokens < 0 || delta.timedDurationMs < 0;
}

/**
 * Engine A (single device): Active rolling-window live token burn rate tracker.
 * - Uses native message-level timed durations (NEVER poll intervals!).
 * - Active burst window (`activeMs = 8_000ms`), dim-hold (`activeMs..clearMs = 180_000ms`), clear (`>= clearMs`).
 * - Per-model attribution with residual unattributed fallback; resets cleanly on negative delta.
 */
export function createLiveTokenRateTracker({
  activeMs = DEFAULT_ACTIVE_MS,
  clearMs = DEFAULT_CLEAR_MS,
} = {}) {
  let baseline = null;
  let baselineModels = null;
  const activeModelSamples = new Map();
  let unattributedSample = null;
  let lastReading = null;
  let revision = 0;

  function clearSamples() {
    activeModelSamples.clear();
    unattributedSample = null;
    lastReading = null;
  }

  function pruneExpired(now) {
    for (const [model, sample] of activeModelSamples.entries()) {
      if (now - sample.sampledAt >= activeMs) {
        activeModelSamples.delete(model);
      }
    }
    if (unattributedSample && now - unattributedSample.sampledAt >= activeMs) {
      unattributedSample = null;
    }
  }

  function buildActiveReading(now) {
    pruneExpired(now);
    const hasActive = activeModelSamples.size > 0 || unattributedSample !== null;
    if (hasActive) {
      let totalSpeed = 0;
      let totalBurn = 0;
      let latestSampledAt = 0;
      const models = {};

      for (const [model, sample] of activeModelSamples.entries()) {
        totalSpeed += sample.speed;
        totalBurn += sample.burn;
        if (sample.sampledAt > latestSampledAt) latestSampledAt = sample.sampledAt;
        models[model] = {
          speed: sample.speed,
          burn: sample.burn,
          sampledAt: sample.sampledAt,
        };
      }
      if (unattributedSample) {
        totalSpeed += unattributedSample.speed;
        totalBurn += unattributedSample.burn;
        if (unattributedSample.sampledAt > latestSampledAt) {
          latestSampledAt = unattributedSample.sampledAt;
        }
      }

      const speed = capRate(totalSpeed);
      const burn = capRate(totalBurn);
      lastReading = { speed, burn, sampledAt: latestSampledAt };
      return {
        speed,
        burn,
        active: true,
        idle: false,
        revision,
        sampledAt: latestSampledAt,
        models,
      };
    }

    if (lastReading) {
      const age = now - lastReading.sampledAt;
      if (age < clearMs) {
        return {
          speed: lastReading.speed,
          burn: lastReading.burn,
          active: false,
          idle: true,
          revision,
          sampledAt: lastReading.sampledAt,
          models: {},
        };
      }
      lastReading = null;
    }

    return {
      speed: null,
      burn: null,
      active: false,
      idle: false,
      revision,
      sampledAt: null,
      models: {},
    };
  }

  function update(snapshot, now = Date.now()) {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    if (!snapshot || typeof snapshot !== "object") {
      return buildActiveReading(safeNow);
    }

    const current = normalizeCounterTriple(snapshot);
    const currentModels = normalizeModelThroughput(snapshot.modelThroughput);

    if (!baseline) {
      baseline = current;
      baselineModels = currentModels;
      return buildActiveReading(safeNow);
    }

    const stepDelta = subtractTriple(current, baseline);
    if (hasNegativeTriple(stepDelta)) {
      // Midnight reset or reconfiguration: wipe samples and re-baseline.
      clearSamples();
      baseline = current;
      baselineModels = currentModels;
      return buildActiveReading(safeNow);
    }

    baseline = current;
    const prevModels = baselineModels;
    baselineModels = currentModels;

    if (stepDelta.timedDurationMs === 0) {
      return buildActiveReading(safeNow);
    }

    pruneExpired(safeNow);

    // Attempt per-model attribution when modelThroughput deltas are non-negative and <= stepDelta.
    let attributed = false;
    if (currentModels && prevModels) {
      const allModels = new Set([...Object.keys(currentModels), ...Object.keys(prevModels)]);
      const modelDeltas = [];
      let sumTokens = 0;
      let sumOutput = 0;
      let sumDuration = 0;
      let valid = true;

      for (const model of allModels) {
        const curM = currentModels[model] || { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
        const prevM = prevModels[model] || { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
        const delta = subtractTriple(curM, prevM);
        if (hasNegativeTriple(delta)) {
          valid = false;
          break;
        }
        sumTokens += delta.timedTokens;
        sumOutput += delta.timedOutputTokens;
        sumDuration += delta.timedDurationMs;
        if (delta.timedDurationMs > 0) {
          modelDeltas.push([model, delta]);
        }
      }

      if (
        valid &&
        sumTokens <= stepDelta.timedTokens &&
        sumOutput <= stepDelta.timedOutputTokens &&
        sumDuration <= stepDelta.timedDurationMs
      ) {
        attributed = true;
        for (const [model, delta] of modelDeltas) {
          const rates = computeTimedTokenRates(delta);
          if (rates.speed !== null && rates.burn !== null) {
            activeModelSamples.set(model, {
              speed: rates.speed,
              burn: rates.burn,
              sampledAt: safeNow,
            });
          }
        }
        const residual = {
          timedTokens: stepDelta.timedTokens - sumTokens,
          timedOutputTokens: stepDelta.timedOutputTokens - sumOutput,
          timedDurationMs: stepDelta.timedDurationMs - sumDuration,
        };
        if (residual.timedDurationMs > 0) {
          const residualRates = computeTimedTokenRates(residual);
          if (residualRates.speed !== null && residualRates.burn !== null) {
            unattributedSample = {
              speed: residualRates.speed,
              burn: residualRates.burn,
              sampledAt: safeNow,
            };
          }
        }
      }
    }

    if (!attributed) {
      activeModelSamples.clear();
      const deviceRates = computeTimedTokenRates(stepDelta);
      if (deviceRates.speed !== null && deviceRates.burn !== null) {
        unattributedSample = {
          speed: deviceRates.speed,
          burn: deviceRates.burn,
          sampledAt: safeNow,
        };
      }
    }

    revision += 1;
    return buildActiveReading(safeNow);
  }

  return {
    update,
    read(now = Date.now()) {
      return buildActiveReading(Number.isFinite(now) ? now : Date.now());
    },
    reset() {
      baseline = null;
      baselineModels = null;
      clearSamples();
      revision = 0;
    },
  };
}

/**
 * Engine A (multi-device fleet): Maintains one tracker per non-stale device and SUMS
 * active device rates (`sum(device.speed)`, `sum(device.burn)`). Never averages across devices.
 */
export function createLiveTokenRateGroupTracker({
  activeMs = DEFAULT_ACTIVE_MS,
  clearMs = DEFAULT_CLEAR_MS,
  staleMs = DEFAULT_CLEAR_MS,
} = {}) {
  const devices = new Map();
  let lastFleetReading = null;
  let fleetRevision = 0;

  function ensureDevice(deviceId) {
    let entry = devices.get(deviceId);
    if (!entry) {
      entry = {
        tracker: createLiveTokenRateTracker({ activeMs, clearMs }),
        lastSeenAt: 0,
        lastDeviceRevision: 0,
        stale: false,
      };
      devices.set(deviceId, entry);
    }
    return entry;
  }

  function read(now = Date.now()) {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    let activeSpeed = 0;
    let activeBurn = 0;
    let activeCount = 0;
    let latestSampledAt = 0;
    const perDevice = {};

    for (const [deviceId, entry] of devices.entries()) {
      if (entry.stale || (entry.lastSeenAt > 0 && safeNow - entry.lastSeenAt >= staleMs)) {
        continue;
      }
      const reading = entry.tracker.read(safeNow);
      perDevice[deviceId] = reading;
      if (reading.active && reading.speed !== null && reading.burn !== null) {
        activeSpeed += reading.speed;
        activeBurn += reading.burn;
        activeCount += 1;
        if (reading.sampledAt && reading.sampledAt > latestSampledAt) {
          latestSampledAt = reading.sampledAt;
        }
      }
    }

    if (activeCount > 0) {
      const speed = capRate(activeSpeed);
      const burn = capRate(activeBurn);
      lastFleetReading = { speed, burn, sampledAt: latestSampledAt || safeNow };
      return {
        speed,
        burn,
        active: true,
        idle: false,
        activeDevices: activeCount,
        revision: fleetRevision,
        sampledAt: lastFleetReading.sampledAt,
        devices: perDevice,
      };
    }

    if (lastFleetReading) {
      const age = safeNow - lastFleetReading.sampledAt;
      if (age < clearMs) {
        return {
          speed: lastFleetReading.speed,
          burn: lastFleetReading.burn,
          active: false,
          idle: true,
          activeDevices: 0,
          revision: fleetRevision,
          sampledAt: lastFleetReading.sampledAt,
          devices: perDevice,
        };
      }
      lastFleetReading = null;
    }

    return {
      speed: null,
      burn: null,
      active: false,
      idle: false,
      activeDevices: 0,
      revision: fleetRevision,
      sampledAt: null,
      devices: perDevice,
    };
  }

  function updateDevice(deviceId, snapshot, now = Date.now(), { stale = false } = {}) {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    const id = String(deviceId || "").trim();
    if (!id) return read(safeNow);
    const entry = ensureDevice(id);
    entry.stale = Boolean(stale);
    if (!entry.stale) {
      entry.lastSeenAt = safeNow;
      const reading = entry.tracker.update(snapshot, safeNow);
      if (reading.revision > entry.lastDeviceRevision) {
        entry.lastDeviceRevision = reading.revision;
        fleetRevision += 1;
      }
    }
    return read(safeNow);
  }

  function update(deviceInputs, now = Date.now()) {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    if (Array.isArray(deviceInputs)) {
      for (const item of deviceInputs) {
        if (!item || typeof item !== "object" || !item.deviceId) continue;
        const stale =
          item.stale === true ||
          (Number.isFinite(item.updatedAtMs) && safeNow - item.updatedAtMs >= staleMs);
        updateDevice(item.deviceId, item.snapshot ?? item, safeNow, { stale });
      }
    } else if (deviceInputs && typeof deviceInputs === "object") {
      for (const [deviceId, snapshot] of Object.entries(deviceInputs)) {
        const stale = snapshot?.stale === true;
        updateDevice(deviceId, snapshot, safeNow, { stale });
      }
    }
    return read(safeNow);
  }

  return {
    update,
    updateDevice,
    removeDevice(deviceId) {
      devices.delete(String(deviceId || "").trim());
    },
    read,
    reset() {
      devices.clear();
      lastFleetReading = null;
      fleetRevision = 0;
    },
  };
}

/**
 * Sparkline rolling history buffer for live token burn rate.
 * Retains up to `maxPoints` (60) over `windowMs` (5 min), pushing only on fresh non-idle revisions.
 */
export function createLiveTokenRateHistory({
  windowMs = LIVE_RATE_HISTORY_MS,
  maxPoints = LIVE_RATE_MAX_POINTS,
} = {}) {
  const points = [];
  let lastRevision = -1;

  function prune(now) {
    const cutoff = now - windowMs;
    while (points.length > 0 && points[0].at < cutoff) {
      points.shift();
    }
    while (points.length > maxPoints) {
      points.shift();
    }
  }

  return {
    push(reading, now = Date.now()) {
      const safeNow = Number.isFinite(now) ? now : Date.now();
      prune(safeNow);
      if (!reading || typeof reading !== "object") return false;
      if (reading.idle === true || reading.active === false) return false;
      if (!Number.isFinite(reading.burn)) return false;
      const rev = Number.isFinite(reading.revision) ? reading.revision : null;
      if (rev === null || rev <= lastRevision) return false;

      lastRevision = rev;
      points.push({
        at: safeNow,
        burn: reading.burn,
        speed: Number.isFinite(reading.speed) ? reading.speed : null,
        revision: rev,
      });
      prune(safeNow);
      return true;
    },
    getPoints(now = Date.now()) {
      prune(Number.isFinite(now) ? now : Date.now());
      return points.map((p) => ({ ...p }));
    },
    clear() {
      points.length = 0;
      lastRevision = -1;
    },
  };
}

/**
 * Rolling-window wall-clock burn rate for timestamp-only logs lacking per-message duration.
 * Exposes `wallClockTpm` separately so it never pollutes native timed `tok/s`.
 */
export function computeRollingWallClockBurnRate(
  records = [],
  now = Date.now(),
  windowMs = LIVE_RATE_HISTORY_MS,
) {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const safeWindowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : LIVE_RATE_HISTORY_MS;
  const cutoff = safeNow - safeWindowMs;
  let totalTokens = 0;
  let recordCount = 0;

  if (Array.isArray(records)) {
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      const tsRaw = record.timestamp ?? record.ms ?? record.at;
      const ts =
        typeof tsRaw === "number"
          ? tsRaw
          : typeof tsRaw === "string"
            ? Date.parse(tsRaw)
            : NaN;
      if (!Number.isFinite(ts) || ts < cutoff || ts > safeNow) continue;

      const tokens = Number.isFinite(record.tokens)
        ? record.tokens
        : Number.isFinite(record.totalTokens)
          ? record.totalTokens
          : finiteNumber(record.inputTokens, 0) + finiteNumber(record.outputTokens, 0);
      if (!Number.isFinite(tokens) || tokens < 0) continue;

      totalTokens += tokens;
      recordCount += 1;
    }
  }

  const windowMinutes = safeWindowMs / 60_000;
  const wallClockTpm = capRate(totalTokens / windowMinutes) ?? 0;

  return {
    wallClockTpm,
    totalTokens,
    recordCount,
    windowMs: safeWindowMs,
    active: totalTokens > 0,
  };
}

/**
 * Engine B: Quota Percentage Urgency & Adaptive Poll Interval Tracker.
 * - Strictly gated to live probes on non-credit percentage windows (never seeded snapshots).
 * - Asymmetric EWMA: accelerating (`instant >= prev`) adopts immediately; slowing decays `0.3 * instant + 0.7 * prev`.
 * - Reset detection (`resetsAt` change or `usedPercent` drop): re-baselines `usedPercent`, carries prior `rate`.
 * - Adaptive delay: `clamp(((100 - usedPercent) / rate) / 4, 60_000, 300_000)`.
 */
export function createQuotaUrgencyTracker({
  releaseWeight = LIMITS_URGENCY_RELEASE_WEIGHT,
  samplesAhead = LIMITS_URGENCY_SAMPLES_AHEAD,
  floorMs = LIMITS_URGENCY_FLOOR_MS,
  baseMs = LIMITS_ADAPTIVE_BASE_MS,
} = {}) {
  const states = new Map();

  function computeDelay(usedPercent, ratePerMs) {
    if (!Number.isFinite(ratePerMs) || ratePerMs <= 0) {
      return { ttlMs: null, nextPollDelayMs: baseMs };
    }
    const remainingPercent = Math.max(0, 100 - usedPercent);
    const ttlMs = remainingPercent / ratePerMs;
    const rawDelay = ttlMs / samplesAhead;
    const nextPollDelayMs = Math.round(clamp(rawDelay, floorMs, baseMs));
    return { ttlMs, nextPollDelayMs };
  }

  function observe(sample = {}) {
    if (!sample || typeof sample !== "object") {
      return { ignored: true, reason: "invalid_sample", ratePerMs: null, nextPollDelayMs: baseMs };
    }
    if (sample.isLiveProbe !== true) {
      return { ignored: true, reason: "not_live_probe", ratePerMs: null, nextPollDelayMs: baseMs };
    }
    if (sample.isCredit === true || sample.kind === "credit" || sample.metric === "balance") {
      return { ignored: true, reason: "credit_window", ratePerMs: null, nextPollDelayMs: baseMs };
    }
    const usedPercent = sample.usedPercent;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) {
      return { ignored: true, reason: "invalid_percent", ratePerMs: null, nextPollDelayMs: baseMs };
    }

    const providerIdentity = String(sample.providerIdentity ?? sample.providerId ?? "").trim();
    if (!providerIdentity) {
      return { ignored: true, reason: "missing_provider", ratePerMs: null, nextPollDelayMs: baseMs };
    }

    const kind = String(sample.kind ?? "quota");
    const metric = String(sample.metric ?? "percent");
    const label = String(sample.label ?? sample.windowId ?? "default");
    const key = `${providerIdentity}\0${kind}:${metric}:${label}`;
    const observedAt = Number.isFinite(sample.observedAt) ? sample.observedAt : Date.now();
    const resetsAt = sample.resetsAt ?? null;

    const prev = states.get(key);
    if (!prev) {
      const initial = {
        key,
        providerIdentity,
        kind,
        metric,
        label,
        usedPercent,
        resetsAt,
        observedAt,
        ratePerMs: 0,
        ttlMs: null,
        nextPollDelayMs: baseMs,
      };
      states.set(key, initial);
      return {
        ignored: false,
        resetDetected: false,
        ratePerMs: 0,
        ratePerHour: 0,
        ttlMs: null,
        nextPollDelayMs: baseMs,
      };
    }

    if (observedAt <= prev.observedAt) {
      return {
        ignored: true,
        reason: "non_advancing_timestamp",
        ratePerMs: prev.ratePerMs,
        ratePerHour: prev.ratePerMs * 3_600_000,
        ttlMs: prev.ttlMs,
        nextPollDelayMs: prev.nextPollDelayMs,
      };
    }

    const resetsChanged = resetsAt !== null && prev.resetsAt !== null && resetsAt !== prev.resetsAt;
    const dropped = usedPercent < prev.usedPercent;
    const resetDetected = resetsChanged || dropped;

    let nextRate;
    if (resetDetected) {
      // Carry prior rate across window reset so urgency doesn't blindly relax.
      nextRate = prev.ratePerMs;
    } else {
      const elapsedMs = observedAt - prev.observedAt;
      const instantRate = (usedPercent - prev.usedPercent) / elapsedMs;
      if (instantRate >= prev.ratePerMs) {
        nextRate = instantRate;
      } else {
        nextRate = releaseWeight * instantRate + (1 - releaseWeight) * prev.ratePerMs;
      }
    }

    const { ttlMs, nextPollDelayMs } = computeDelay(usedPercent, nextRate);
    const updated = {
      key,
      providerIdentity,
      kind,
      metric,
      label,
      usedPercent,
      resetsAt,
      observedAt,
      ratePerMs: nextRate,
      ttlMs,
      nextPollDelayMs,
    };
    states.set(key, updated);

    return {
      ignored: false,
      resetDetected,
      ratePerMs: nextRate,
      ratePerHour: nextRate * 3_600_000,
      ttlMs,
      nextPollDelayMs,
    };
  }

  return {
    observe,
    getNextPollDelayMs(providerIdentity) {
      const target = String(providerIdentity || "").trim();
      let minDelay = baseMs;
      for (const state of states.values()) {
        if (state.providerIdentity === target && state.nextPollDelayMs < minDelay) {
          minDelay = state.nextPollDelayMs;
        }
      }
      return minDelay;
    },
    getWindowState(providerIdentity, { kind = "quota", metric = "percent", label = "default" } = {}) {
      const key = `${String(providerIdentity || "").trim()}\0${kind}:${metric}:${label}`;
      const state = states.get(key);
      return state ? { ...state } : null;
    },
    getAllStates() {
      return [...states.values()].map((s) => ({ ...s }));
    },
    reset() {
      states.clear();
    },
  };
}
