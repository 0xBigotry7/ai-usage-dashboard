import { createHash } from "node:crypto";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  clampPercent,
  expectAnswer,
  HUB_VERSION,
  numberOrNull,
  providerError,
  readJson,
  SERVER_ANSWERED,
  toIsoTime,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  sanitizeErrorText,
  withRetryAfter,
} from "../provider-refresh.mjs";

const ZAI = {
  id: "zai",
  name: "Z.AI / GLM",
  shortName: "ZA",
  accent: "#3b82f6",
  authMessage: "Z.AI / GLM credential is not usable. Check ZAI_API_KEY.",
};

const REQUEST_TIMEOUT_MS = 12_000;
const GLOBAL_ORIGIN = "https://api.z.ai";
const CN_ORIGIN = "https://open.bigmodel.cn";
const ZCODE_BALANCE_URL = "https://zcode.z.ai/api/v1/zcode-plan/billing/balance";

// Tracks cumulative cash spend per hashed key so positive deltas can be
// reported without retaining raw credentials in memory.
const lastSeenSpendByKey = new Map();

function keyFingerprint(value) {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function personalApiKey(env) {
  return (
    env?.ZAI_API_KEY?.trim() ||
    env?.Z_AI_API_KEY?.trim() ||
    env?.GLM_API_KEY?.trim() ||
    env?.ZHIPU_API_KEY?.trim() ||
    ""
  );
}

function teamCredentials(env) {
  const apiKey =
    env?.ZAI_TEAM_API_KEY?.trim() ||
    env?.BIGMODEL_TEAM_API_KEY?.trim() ||
    "";
  const organizationId = env?.ZAI_TEAM_ORGANIZATION_ID?.trim() || "";
  const projectId = env?.ZAI_TEAM_PROJECT_ID?.trim() || "";
  return { apiKey, organizationId, projectId };
}

function resolveZaiRegion(env) {
  const raw = (
    env?.ZAI_API_REGION?.trim() ||
    env?.Z_AI_API_REGION?.trim() ||
    env?.Z_AI_API_HOST?.trim() ||
    ""
  ).toLowerCase();
  if (
    raw === "bigmodel-cn" ||
    raw === "bigmodel" ||
    raw === "cn" ||
    raw === "china" ||
    raw.includes("bigmodel.cn")
  ) {
    return { region: "bigmodel-cn", origin: CN_ORIGIN, currency: "CNY" };
  }
  return { region: "global", origin: GLOBAL_ORIGIN, currency: "USD" };
}

export function isZaiConfigured(env = process.env) {
  const team = teamCredentials(env);
  return Boolean(
    personalApiKey(env) ||
      team.apiKey ||
      env?.ZAI_ZCODE_TOKEN?.trim(),
  );
}

function parseTimestampIso(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    return toIsoTime(ms);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      const ms = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
      return toIsoTime(ms);
    }
    return toIsoTime(trimmed);
  }
  return toIsoTime(value);
}

function zaiWindowMinutes(unit, number) {
  const u = numberOrNull(unit);
  const n = numberOrNull(number);
  if (u === null || n === null || n <= 0) return null;
  if (u === 5) return n;
  if (u === 3) return n * 60;
  if (u === 1) return n * 1440;
  if (u === 6) return n * 10080;
  return null;
}

function zaiUsedPercent(entry) {
  const usage = numberOrNull(entry?.usage);
  const remaining = numberOrNull(entry?.remaining);
  const currentValue = numberOrNull(entry?.currentValue ?? entry?.current_value);
  if (usage !== null && usage > 0) {
    const usedRaw =
      remaining !== null
        ? Math.max(usage - remaining, currentValue ?? -Infinity)
        : currentValue;
    if (usedRaw !== null && Number.isFinite(usedRaw)) {
      const clampedUsed = Math.max(0, Math.min(usage, usedRaw));
      return clampPercent((clampedUsed / usage) * 100);
    }
  }
  return clampPercent(
    numberOrNull(entry?.percentage ?? entry?.usedPercent ?? entry?.used_percent),
  );
}

function selectActiveSubscription(subscriptionBody) {
  const items = Array.isArray(subscriptionBody?.data) ? subscriptionBody.data : [];
  if (!items.length) return null;
  return (
    items.find((item) => item?.inCurrentPeriod === true && item?.status === "VALID") ||
    items.find((item) => item?.inCurrentPeriod === true) ||
    items.find((item) => item?.status === "VALID") ||
    items[0] ||
    null
  );
}

const PLAN_NAME_FIELDS = [
  "product_name",
  "productName",
  "plan_name",
  "planName",
  "package_name",
  "packageName",
  "plan",
  "plan_type",
  "planType",
  "level",
];

function extractPlanName(obj) {
  if (!obj || typeof obj !== "object") return null;
  for (const field of PLAN_NAME_FIELDS) {
    const val = obj[field];
    if (typeof val === "string" && val.trim()) {
      return val.trim().slice(0, 80);
    }
  }
  return null;
}

function planFromResponses(subscriptionBody, quotaBody) {
  const activeSub = selectActiveSubscription(subscriptionBody);
  return (
    extractPlanName(activeSub) ||
    extractPlanName(quotaBody?.data) ||
    null
  );
}

function parseZaiLimitEntries(quotaBody, subscriptionBody, { idPrefix = "", group = null, groupRank = 0 } = {}) {
  const rawLimits = quotaBody?.data?.limits;
  if (!Array.isArray(rawLimits)) return [];

  const activeSub = selectActiveSubscription(subscriptionBody);
  const subRenewIso = parseTimestampIso(
    activeSub?.next_renew_time ?? activeSub?.nextRenewTime,
  );

  const tokenLimits = [];
  const mcpLimits = [];

  for (const entry of rawLimits) {
    if (!entry || typeof entry !== "object") continue;
    const type = String(entry.type ?? entry.limit_type ?? "").trim().toUpperCase();
    const usedPercent = zaiUsedPercent(entry);
    if (usedPercent === null) continue;

    const usage = numberOrNull(entry.usage);
    const remaining = numberOrNull(entry.remaining);
    const currentValue = numberOrNull(entry.currentValue ?? entry.current_value);
    const used =
      usage !== null && usage > 0
        ? remaining !== null
          ? Math.max(0, Math.min(usage, Math.max(usage - remaining, currentValue ?? -Infinity)))
          : currentValue
        : currentValue;
    const resetsAt = parseTimestampIso(entry.nextResetTime ?? entry.next_reset_time);

    if (type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT") {
      tokenLimits.push({
        windowMinutes: zaiWindowMinutes(entry.unit, entry.number),
        usedPercent,
        used,
        limit: usage,
        remaining,
        resetsAt,
      });
    } else if (type === "TIME_LIMIT") {
      // Z.ai sends a misleading unit=5, number=1 (1 minute) for a monthly MCP
      // quota bucket. Drop windowMinutes and classify it as a monthly billing meter.
      mcpLimits.push({
        id: `${idPrefix}mcp`,
        label: group ? `${group} · MCP` : "MCP",
        kind: "billing",
        resetDescription: "Monthly",
        durationSeconds: null,
        usedPercent,
        used,
        limit: usage,
        remaining,
        resetsAt: resetsAt ?? subRenewIso,
        ...(group ? { group, groupRank } : {}),
      });
    }
  }

  tokenLimits.sort(
    (a, b) => (a.windowMinutes ?? Number.POSITIVE_INFINITY) - (b.windowMinutes ?? Number.POSITIVE_INFINITY),
  );

  const windows = [];
  const makeTokenWindow = (item, slot) => {
    const isSession = slot === "five_hour";
    const defaultMinutes = isSession ? 300 : 10080;
    const minutes = item.windowMinutes ?? defaultMinutes;
    const baseLabel = isSession ? "5-hour" : "Weekly";
    return {
      id: `${idPrefix}${slot}`,
      label: group ? `${group} · ${baseLabel}` : baseLabel,
      durationSeconds: minutes * 60,
      usedPercent: item.usedPercent,
      used: item.used,
      limit: item.limit,
      remaining: item.remaining,
      resetsAt: item.resetsAt,
      ...(group ? { group, groupRank } : {}),
    };
  };

  if (tokenLimits.length >= 2) {
    windows.push(makeTokenWindow(tokenLimits[0], "five_hour"));
    windows.push(makeTokenWindow(tokenLimits[tokenLimits.length - 1], "weekly"));
  } else if (tokenLimits.length === 1) {
    const only = tokenLimits[0];
    const slot = only.windowMinutes !== null && only.windowMinutes <= 360
      ? "five_hour"
      : "weekly";
    windows.push(makeTokenWindow(only, slot));
  }

  windows.push(...mcpLimits);
  return windows;
}

function parseCashBalance(cashBalanceBody, region, previousTotalSpend = null) {
  const data = cashBalanceBody?.data;
  if (!data || typeof data !== "object") return null;
  const rawBalance = data.availableBalance;
  if (rawBalance === null || rawBalance === undefined || rawBalance === "") return null;
  const parsed = numberOrNull(rawBalance);
  if (parsed === null) return null;

  const value = Math.max(0, parsed);
  const currency = region === "bigmodel-cn" ? "CNY" : "USD";

  // Check null/undefined/empty explicitly before numeric coercion so
  // Number(null) === 0 is never mistaken for a real zero spend reading.
  const rawSpend = data.totalSpendAmount;
  const totalSpend =
    rawSpend !== null && rawSpend !== undefined && rawSpend !== ""
      ? numberOrNull(rawSpend)
      : null;

  let spendDelta = null;
  if (
    totalSpend !== null &&
    previousTotalSpend !== null &&
    Number.isFinite(previousTotalSpend)
  ) {
    spendDelta = totalSpend > previousTotalSpend
      ? Math.round((totalSpend - previousTotalSpend) * 1e6) / 1e6
      : 0;
  }

  return {
    label: `Cash balance (${currency})`,
    value,
    unit: currency,
    ...(totalSpend !== null ? { totalSpend } : {}),
    ...(spendDelta !== null ? { spendDelta } : {}),
  };
}

export function parseZcodeStartPlanBalances(zcodeBody, { idPrefix = "zcode_", group = null, groupRank = 0 } = {}) {
  const data = zcodeBody?.data ?? zcodeBody;
  if (!data || typeof data !== "object" || !Array.isArray(data.balances)) return [];

  const entitlementsById = new Map();
  const plans = Array.isArray(data.plans) ? data.plans : [];
  for (const plan of plans) {
    const planId = plan?.plan_id ?? plan?.id ?? null;
    const userPlanId = plan?.user_plan_id ?? null;
    const entitlements = Array.isArray(plan?.entitlements) ? plan.entitlements : [];
    for (const ent of entitlements) {
      if (!ent || typeof ent !== "object") continue;
      const entId = ent.entitlement_id ?? ent.id;
      if (entId != null) {
        entitlementsById.set(String(entId), ent);
        if (planId != null) entitlementsById.set(`${planId}:${entId}`, ent);
        if (userPlanId != null) entitlementsById.set(`${userPlanId}:${entId}`, ent);
      }
    }
  }

  const groups = new Map();
  for (const entry of data.balances) {
    if (!entry || typeof entry !== "object") continue;
    const showName = typeof entry.show_name === "string" ? entry.show_name.trim() : "";
    const key = showName.toLowerCase();
    if (!key) continue;

    let total = numberOrNull(entry.total_units);
    let used = numberOrNull(entry.used_units);
    let remaining = numberOrNull(entry.remaining_units);
    if (total === null && used !== null && remaining !== null) total = used + remaining;
    if (used === null && total !== null && remaining !== null) used = Math.max(0, total - remaining);
    if (remaining === null && total !== null && used !== null) remaining = Math.max(0, total - used);
    if (total === null || total <= 0 || used === null) continue;

    const entId = entry.entitlement_id;
    const ent =
      (entry.user_plan_id != null && entId != null && entitlementsById.get(`${entry.user_plan_id}:${entId}`)) ||
      (entry.plan_id != null && entId != null && entitlementsById.get(`${entry.plan_id}:${entId}`)) ||
      (entId != null && entitlementsById.get(String(entId))) ||
      null;
    const period = String(ent?.period ?? "").trim().toLowerCase();

    let boundaryIso = null;
    let boundaryKind = null;
    if (period === "daily") {
      boundaryIso = parseTimestampIso(entry.period_end ?? entry.expires_at);
      boundaryKind = boundaryIso ? "reset" : null;
    } else if (period === "one_time") {
      boundaryIso = parseTimestampIso(entry.expires_at ?? entry.period_end);
      boundaryKind = boundaryIso ? "expiry" : null;
    } else if (entry.period_end != null) {
      boundaryIso = parseTimestampIso(entry.period_end);
      boundaryKind = boundaryIso ? "reset" : null;
    } else if (entry.expires_at != null) {
      boundaryIso = parseTimestampIso(entry.expires_at);
      boundaryKind = boundaryIso ? "expiry" : null;
    }

    if (!groups.has(key)) {
      groups.set(key, {
        label: showName,
        total: 0,
        used: 0,
        remaining: 0,
        earliestMs: null,
        earliestIso: null,
        boundaryKinds: new Set(),
      });
    }
    const bucket = groups.get(key);
    bucket.total += total;
    bucket.used += Math.max(0, used);
    bucket.remaining += Math.max(0, remaining ?? Math.max(0, total - used));
    if (boundaryKind) bucket.boundaryKinds.add(boundaryKind);
    if (boundaryIso) {
      const ms = Date.parse(boundaryIso);
      if (Number.isFinite(ms) && (bucket.earliestMs === null || ms < bucket.earliestMs)) {
        bucket.earliestMs = ms;
        bucket.earliestIso = boundaryIso;
      }
    }
  }

  const windows = [];
  for (const [key, bucket] of groups) {
    if (bucket.total <= 0) continue;
    const slug = key.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "plan";
    const boundaryKind =
      bucket.boundaryKinds.size > 1
        ? "mixed"
        : bucket.boundaryKinds.size === 1
          ? [...bucket.boundaryKinds][0]
          : null;
    windows.push({
      id: `${idPrefix}${slug}`,
      label: group ? `${group} · ${bucket.label}` : bucket.label,
      durationSeconds: boundaryKind === "reset" ? 86_400 : null,
      usedPercent: clampPercent((Math.max(0, Math.min(bucket.total, bucket.used)) / bucket.total) * 100),
      used: bucket.used,
      limit: bucket.total,
      remaining: bucket.remaining,
      resetsAt: bucket.earliestIso,
      ...(boundaryKind ? { boundaryKind } : {}),
      ...(group ? { group, groupRank } : {}),
    });
  }
  return windows;
}

function readZaiEnvelope(payload, { allowNoSubscription = false } = {}) {
  if (!payload || typeof payload !== "object") {
    throw new Error("The service returned an unexpected answer.");
  }
  const code = numberOrNull(payload.code);
  if (code === 401 || code === 403) {
    const error = new Error(sanitizeErrorText(payload.msg || payload.message) || `HTTP ${code}`);
    error.status = code;
    error.payload = payload;
    error[SERVER_ANSWERED] = true;
    throw error;
  }
  if (allowNoSubscription && code === 500) {
    return { noSubscription: true, payload };
  }
  if (payload.success === false && code !== null && code !== 200 && code !== 0) {
    const error = new Error(
      sanitizeErrorText(payload.msg || payload.message) || `Z.AI error code ${code}`,
    );
    error.status = code === 429 ? 429 : code >= 400 && code < 600 ? code : 502;
    error.payload = payload;
    error[SERVER_ANSWERED] = true;
    throw error;
  }
  return { noSubscription: false, payload };
}

export function normalizeZaiUsage(
  quotaBody,
  {
    subscriptionBody = null,
    cashBalanceBody = null,
    teamQuotaBody = null,
    zcodeBody = null,
    noSubscription = false,
    region = "global",
    updatedAt = new Date().toISOString(),
    source = region === "bigmodel-cn" ? "BigModel Coding Plan API" : "Z.AI Coding Plan API",
    sourceKind = "api_key",
    previousTotalSpend = null,
  } = {},
) {
  if (quotaBody) {
    const envelope = readZaiEnvelope(quotaBody, { allowNoSubscription: true });
    if (envelope.noSubscription) {
      noSubscription = true;
      quotaBody = null;
    }
  }
  if (teamQuotaBody) {
    readZaiEnvelope(teamQuotaBody);
  }
  if (cashBalanceBody) {
    readZaiEnvelope(cashBalanceBody);
  }
  if (zcodeBody) {
    readZaiEnvelope(zcodeBody);
  }

  const hasPersonal = Boolean(quotaBody && Array.isArray(quotaBody?.data?.limits));
  const hasTeam = Boolean(teamQuotaBody && Array.isArray(teamQuotaBody?.data?.limits));
  const hasZcode = Boolean(zcodeBody && Array.isArray((zcodeBody?.data ?? zcodeBody)?.balances));
  const balance = cashBalanceBody
    ? parseCashBalance(cashBalanceBody, region, previousTotalSpend)
    : null;

  expectAnswer(hasPersonal || hasTeam || hasZcode || Boolean(balance) || noSubscription);

  const activeLanes = [hasPersonal, hasTeam, hasZcode].filter(Boolean).length;
  const multiLane = activeLanes > 1;
  const windows = [];
  let rank = 0;

  if (hasPersonal) {
    windows.push(
      ...parseZaiLimitEntries(quotaBody, subscriptionBody, {
        idPrefix: multiLane ? "personal_" : "",
        group: multiLane ? "Personal" : null,
        groupRank: rank++,
      }),
    );
  }
  if (hasTeam) {
    windows.push(
      ...parseZaiLimitEntries(teamQuotaBody, null, {
        idPrefix: multiLane ? "team_" : "",
        group: multiLane ? "Team" : null,
        groupRank: rank++,
      }),
    );
  }
  if (hasZcode) {
    windows.push(
      ...parseZcodeStartPlanBalances(zcodeBody, {
        idPrefix: multiLane ? "zcode_" : "",
        group: multiLane ? "ZCode" : null,
        groupRank: rank++,
      }),
    );
  }

  const planParts = [];
  const personalPlan = planFromResponses(subscriptionBody, quotaBody);
  if (personalPlan) planParts.push(personalPlan);
  if (hasTeam) {
    const teamPlan = extractPlanName(teamQuotaBody?.data) || "Team Coding Plan";
    if (!planParts.includes(teamPlan)) planParts.push(teamPlan);
  }
  if (hasZcode && !planParts.length) {
    planParts.push("ZCode Plan");
  }

  const prepaidOnly = windows.length === 0 && balance !== null;
  let message = null;
  if (prepaidOnly && noSubscription) {
    message = "No active Z.AI coding plan subscription on this key; showing API cash balance.";
  } else if (prepaidOnly) {
    message = "Showing Z.AI API cash balance.";
  } else if (windows.length === 0 && noSubscription) {
    message = "No active Z.AI coding plan subscription on this key.";
  }

  return {
    id: ZAI.id,
    name: ZAI.name,
    shortName: ZAI.shortName,
    accent: ZAI.accent,
    state: "ready",
    ...(prepaidOnly ? { billing: "prepaid" } : {}),
    plan: planParts.length ? planParts.join(" + ") : prepaidOnly ? "API Account" : "Coding Plan",
    source,
    sourceKind,
    host: hostname(),
    updatedAt,
    windows,
    balance,
    message,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function needsSetup(message, source, updatedAt) {
  return {
    ...providerError(ZAI, new Error(message), source, updatedAt),
    state: "needs_configuration",
    retryable: false,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

async function readZcodeDeviceMid(env, options) {
  const explicit = env?.ZAI_ZCODE_DEVICE_MID?.trim();
  if (explicit) return explicit;
  const telemetryPath =
    options?.zcodeTelemetryPath ||
    join(homedir(), ".zcode", "v2", "telemetry-state.json");
  try {
    const data = await readJson(telemetryPath);
    const mid = typeof data?.deviceMid === "string" ? data.deviceMid.trim() : "";
    return mid || null;
  } catch {
    // Missing or unreadable ZCode telemetry file; handled by caller.
    return null;
  }
}

function redactSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      out = out.split(secret).join("[credential]");
    }
  }
  return out;
}

export async function collectZaiUsage(env = process.env, options = {}) {
  const updatedAt = options.updatedAt || new Date().toISOString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const apiKey = personalApiKey(env);
  const team = teamCredentials(env);
  const zcodeToken = env?.ZAI_ZCODE_TOKEN?.trim() || "";
  const { region, origin } = resolveZaiRegion(env);
  const defaultSource =
    region === "bigmodel-cn" ? "BigModel Coding Plan API" : "Z.AI Coding Plan API";

  const hasTeamCreds = Boolean(team.apiKey && team.organizationId && team.projectId);

  if (!apiKey && !team.apiKey && !zcodeToken) {
    return needsSetup(
      "Missing ZAI_API_KEY (or GLM_API_KEY / ZHIPU_API_KEY).",
      "Waiting for Z.AI API Key",
      updatedAt,
    );
  }

  if (team.apiKey && !hasTeamCreds && !apiKey && !zcodeToken) {
    return needsSetup(
      "Z.AI Team Coding Plan requires ZAI_TEAM_API_KEY, ZAI_TEAM_ORGANIZATION_ID, and ZAI_TEAM_PROJECT_ID.",
      "Z.AI Team Coding Plan API",
      updatedAt,
    );
  }

  for (const [label, value] of [
    ["ZAI_API_KEY", apiKey],
    ["ZAI_TEAM_API_KEY", team.apiKey],
    ["ZAI_TEAM_ORGANIZATION_ID", team.organizationId],
    ["ZAI_TEAM_PROJECT_ID", team.projectId],
    ["ZAI_ZCODE_TOKEN", zcodeToken],
  ]) {
    if (value && !isSafeHeaderValue(value)) {
      return needsSetup(
        `${label} contains invalid characters. Re-copy the value without spaces or line breaks.`,
        defaultSource,
        updatedAt,
      );
    }
  }

  let zcodeDeviceMid = null;
  if (zcodeToken) {
    zcodeDeviceMid = await readZcodeDeviceMid(env, options);
    if (zcodeDeviceMid && !isSafeHeaderValue(zcodeDeviceMid)) {
      return needsSetup(
        "ZAI_ZCODE_DEVICE_MID contains invalid characters.",
        "ZCode Billing API",
        updatedAt,
      );
    }
    if (!zcodeDeviceMid && !apiKey && !hasTeamCreds) {
      return needsSetup(
        "ZCode billing requires X-Device-Mid from ~/.zcode/v2/telemetry-state.json or ZAI_ZCODE_DEVICE_MID.",
        "ZCode Billing API",
        updatedAt,
      );
    }
  }

  const userAgent = `AI-Usage-Dashboard/${HUB_VERSION}`;
  const req = (url, headers) =>
    fetchProviderJson(
      url,
      { headers: { Accept: "application/json", "User-Agent": userAgent, ...headers } },
      { timeoutMs, fetchImpl },
    );

  let quotaBody = null;
  let subscriptionBody = null;
  let cashBalanceBody = null;
  let teamQuotaBody = null;
  let zcodeBody = null;
  let noSubscription = false;
  let primaryError = null;
  let previousTotalSpend = null;

  const tasks = [];

  if (apiKey) {
    const authHeaders = { Authorization: `Bearer ${apiKey}` };
    const spendCacheKey = keyFingerprint(`${region}:${apiKey}`);
    previousTotalSpend = options.previousTotalSpend ?? lastSeenSpendByKey.get(spendCacheKey) ?? null;

    tasks.push(
      req(`${origin}/api/monitor/usage/quota/limit`, authHeaders)
        .then((body) => {
          const checked = readZaiEnvelope(body, { allowNoSubscription: true });
          if (checked.noSubscription) noSubscription = true;
          else quotaBody = body;
        })
        .catch((err) => {
          primaryError = err;
        }),
    );

    tasks.push(
      req(`${origin}/api/biz/account/query-customer-account-report`, authHeaders)
        .then((body) => {
          readZaiEnvelope(body);
          cashBalanceBody = body;
          const rawSpend = body?.data?.totalSpendAmount;
          if (rawSpend !== null && rawSpend !== undefined && rawSpend !== "") {
            const parsedSpend = numberOrNull(rawSpend);
            if (parsedSpend !== null) {
              if (lastSeenSpendByKey.size > 128) lastSeenSpendByKey.clear();
              lastSeenSpendByKey.set(spendCacheKey, parsedSpend);
            }
          }
        })
        .catch((err) => {
          if (!primaryError && (err?.status === 401 || err?.status === 403)) {
            primaryError = err;
          }
        }),
    );
  }

  if (hasTeamCreds) {
    tasks.push(
      req(`${CN_ORIGIN}/api/monitor/usage/quota/limit?type=2`, {
        Authorization: `Bearer ${team.apiKey}`,
        "bigmodel-organization": team.organizationId,
        "bigmodel-project": team.projectId,
      })
        .then((body) => {
          readZaiEnvelope(body);
          teamQuotaBody = body;
        })
        .catch((err) => {
          if (!primaryError) primaryError = err;
        }),
    );
  }

  if (zcodeToken && zcodeDeviceMid) {
    tasks.push(
      req(ZCODE_BALANCE_URL, {
        Authorization: `Bearer ${zcodeToken}`,
        "X-Device-Mid": zcodeDeviceMid,
      })
        .then((body) => {
          readZaiEnvelope(body);
          zcodeBody = body;
        })
        .catch((err) => {
          if (!primaryError) primaryError = err;
        }),
    );
  }

  await Promise.all(tasks);

  // Only enrich with subscription list if personal quota returned >= 1 usable window.
  if (apiKey && quotaBody && parseZaiLimitEntries(quotaBody, null).length >= 1) {
    try {
      const sub = await req(`${origin}/api/biz/subscription/list`, {
        Authorization: `Bearer ${apiKey}`,
      });
      readZaiEnvelope(sub);
      subscriptionBody = sub;
    } catch {
      // Plan name enrichment is optional; keep quota reading intact.
    }
  }

  const source =
    !apiKey && hasTeamCreds
      ? "Z.AI Team Coding Plan API"
      : !apiKey && !hasTeamCreds && zcodeToken
        ? "ZCode Billing API"
        : defaultSource;

  const activeSecrets = [apiKey, team.apiKey, zcodeToken].filter(Boolean);
  const hasAnyData = Boolean(
    quotaBody || cashBalanceBody || teamQuotaBody || zcodeBody || noSubscription,
  );
  if (!hasAnyData) {
    const error = primaryError || new Error("Temporarily unable to fetch Z.AI usage data");
    const safeMessage =
      sanitizeErrorText(redactSecrets(error?.message, activeSecrets)) ||
      "Temporarily unable to fetch Z.AI usage data";
    const safeError = Object.assign(new Error(safeMessage), error, { message: safeMessage });
    return withRetryAfter(
      {
        ...providerError(ZAI, safeError, source, updatedAt),
        tokenUsage: null,
        tokenEstimates: [],
      },
      error,
    );
  }

  try {
    return normalizeZaiUsage(quotaBody, {
      subscriptionBody,
      cashBalanceBody,
      teamQuotaBody,
      zcodeBody,
      noSubscription,
      region,
      updatedAt,
      source,
      sourceKind: "api_key",
      previousTotalSpend,
    });
  } catch (error) {
    const safeMessage =
      sanitizeErrorText(redactSecrets(error?.message, activeSecrets)) ||
      "Temporarily unable to parse Z.AI usage data";
    const safeError = Object.assign(new Error(safeMessage), error, { message: safeMessage });
    return withRetryAfter(
      {
        ...providerError(ZAI, safeError, source, updatedAt),
        tokenUsage: null,
        tokenEstimates: [],
      },
      error,
    );
  }
}
