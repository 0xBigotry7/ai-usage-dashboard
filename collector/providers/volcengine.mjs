import { createHash, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  clampPercent,
  clientEnvironment,
  expectAnswer,
  HUB_VERSION,
  killTool,
  notAProgram,
  numberOrNull,
  providerError,
  SERVER_ANSWERED,
  toIsoTime,
  TOOL_PROCESS,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  sanitizeErrorText,
  stripTerminalStyling,
  withRetryAfter,
} from "../provider-refresh.mjs";

const VOLCENGINE = {
  id: "volcengine",
  name: "Volcengine Ark",
  shortName: "VE",
  accent: "#3370ff",
  authMessage:
    "Volcengine Ark credentials are not usable. Check VOLCENGINE_ACCESS_KEY_ID / VOLCENGINE_SECRET_ACCESS_KEY or run arkcli login.",
};

const OPENAPI_HOST = "open.volcengineapi.com";
const OPENAPI_VERSION = "2024-01-01";
const OPENAPI_SERVICE = "ark";
const DEFAULT_REGION = "cn-beijing";
const OPENAPI_CONTENT_TYPE = "application/x-www-form-urlencoded; charset=utf-8";
const OPENAPI_TIMEOUT_MS = 12_000;

const ARKCLI_TIMEOUT_MS = 10_000;
const ARKCLI_MAX_STDOUT_BYTES = 1024 * 1024;
const ARKCLI_MAX_STDERR_BYTES = 64 * 1024;

function rfc3986Encode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hmacSha256(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatVolcTimestamp(date) {
  const iso = date.toISOString();
  // YYYYMMDDTHHMMSSZ
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

// Exact Volcengine OpenAPI HMAC-SHA256 signing (NO "AWS4" prefix on the key).
export function signVolcengineRequest({
  accessKeyId,
  secretAccessKey,
  action,
  version = OPENAPI_VERSION,
  region = DEFAULT_REGION,
  service = OPENAPI_SERVICE,
  host = OPENAPI_HOST,
  method = "POST",
  pathname = "/",
  query = null,
  body = "",
  contentType = OPENAPI_CONTENT_TYPE,
  now = new Date(),
}) {
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Missing Volcengine Access Key ID or Secret Access Key.");
  }
  const date = now instanceof Date ? now : new Date(now);
  const timestamp = formatVolcTimestamp(date);
  const dateStamp = timestamp.slice(0, 8);
  const upperMethod = String(method || "POST").toUpperCase();
  const payloadHash = sha256Hex(body);

  const rawEntries = query
    ? query instanceof URLSearchParams
      ? [...query.entries()]
      : Array.isArray(query)
        ? query
        : Object.entries(query)
    : [
        ["Action", action],
        ["Version", version],
      ];

  const canonicalQuery = rawEntries
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)])
    .sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
    )
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const signedHeaders = "content-type;host;x-content-sha256;x-date";
  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-content-sha256:${payloadHash}\n` +
    `x-date:${timestamp}\n`;

  const canonicalRequest =
    `${upperMethod}\n` +
    `${pathname}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeaders}\n` +
    `${payloadHash}`;

  const credentialScope = `${dateStamp}/${region}/${service}/request`;
  const stringToSign =
    `HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

  // CRITICAL: Volcengine derives dateKey directly from utf8(secretAccessKey)
  // without AWS SigV4's "AWS4" prefix.
  const dateKey = hmacSha256(Buffer.from(secretAccessKey, "utf8"), dateStamp);
  const regionKey = hmacSha256(dateKey, region);
  const serviceKey = hmacSha256(regionKey, service);
  const signingKey = hmacSha256(serviceKey, "request");
  const signature = createHmac("sha256", signingKey)
    .update(stringToSign, "utf8")
    .digest("hex");

  // Do NOT send an explicit Host header on the wire; undici/fetch derives it
  // from the URL while `host` remains part of the signed canonical request.
  const headers = {
    Accept: "application/json",
    "Content-Type": contentType,
    "X-Date": timestamp,
    "X-Content-Sha256": payloadHash,
    Authorization:
      `HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
  };

  return {
    url: `https://${host}${pathname}${canonicalQuery ? `?${canonicalQuery}` : ""}`,
    method: upperMethod,
    headers,
    body,
    timestamp,
    dateStamp,
    credentialScope,
    canonicalRequest,
    stringToSign,
    signature,
  };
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

function cleanPlanLabel(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^PLAN_TIER_/i, "").trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function checkVolcMetadataError(payload) {
  const err = payload?.ResponseMetadata?.Error;
  if (!err || typeof err !== "object") return;
  const code = String(err.Code || err.CodeN || "").trim();
  const message = sanitizeErrorText(err.Message) || code || "Volcengine OpenAPI error";
  const error = new Error(message);
  const codeN = numberOrNull(err.CodeN);
  if (/auth|signature|accessdenied|forbidden|unauthorized|invalidaccesskey/i.test(code)) {
    error.status = 401;
  } else if (codeN === 429 || /throttl|ratelimit|toomanyrequests/i.test(code)) {
    error.status = 429;
  } else if (/notfound/i.test(code)) {
    error.status = 404;
  } else {
    error.status = 502;
  }
  error.payload = payload;
  error[SERVER_ANSWERED] = true;
  throw error;
}

function mapCodingLevel(rawLevel) {
  const normalized = String(rawLevel ?? "").trim().toLowerCase();
  if (
    normalized === "session" ||
    normalized === "5-hour" ||
    normalized === "five_hour" ||
    normalized === "5h"
  ) {
    return { id: "five_hour", label: "5-hour", durationSeconds: 18_000 };
  }
  if (normalized === "daily" || normalized === "day" || normalized === "1d" || normalized === "24h") {
    return { id: "daily", label: "Daily", durationSeconds: 86_400 };
  }
  if (normalized === "weekly" || normalized === "week" || normalized === "7d" || normalized === "1w") {
    return { id: "weekly", label: "Weekly", durationSeconds: 604_800 };
  }
  if (normalized === "monthly" || normalized === "month" || normalized === "30d" || normalized === "1m") {
    return { id: "monthly", label: "Monthly", durationSeconds: 2_592_000 };
  }
  return null;
}

export function normalizeVolcengineCodingUsage(
  payload,
  {
    updatedAt = new Date().toISOString(),
    source = "Volcengine Ark OpenAPI (Coding Plan)",
    sourceKind = "api_key",
  } = {},
) {
  expectAnswer(payload && typeof payload === "object" && !Array.isArray(payload));
  checkVolcMetadataError(payload);

  const result = payload.Result ?? payload.result;
  const quotaUsage = result?.QuotaUsage ?? result?.quotaUsage;
  expectAnswer(result && typeof result === "object" && Array.isArray(quotaUsage));

  const windows = [];
  for (const item of quotaUsage) {
    if (!item || typeof item !== "object") continue;
    const descriptor = mapCodingLevel(item.Level ?? item.level);
    if (!descriptor) continue;
    const usedPercent = clampPercent(numberOrNull(item.Percent ?? item.percent));
    if (usedPercent === null) continue;
    windows.push({
      ...descriptor,
      usedPercent,
      used: null,
      limit: null,
      remaining: null,
      resetsAt: parseTimestampIso(
        item.ResetTimestamp ?? item.resetTimestamp ?? item.reset_time,
      ),
    });
  }

  const uniqueWindows = [
    ...new Map(windows.map((w) => [w.id, w])).values(),
  ].sort((a, b) => a.durationSeconds - b.durationSeconds);

  const plan =
    cleanPlanLabel(
      result.PlanName ??
        result.planName ??
        result.PlanTier ??
        result.planTier ??
        result.ProductName ??
        result.productName ??
        result.PackageName ??
        result.packageName,
    ) || "Coding Plan";

  const resultUpdatedAt =
    parseTimestampIso(result.UpdateTimestamp ?? result.updateTimestamp) ?? updatedAt;

  return {
    id: VOLCENGINE.id,
    name: VOLCENGINE.name,
    shortName: VOLCENGINE.shortName,
    accent: VOLCENGINE.accent,
    state: "ready",
    plan,
    source,
    sourceKind,
    host: hostname(),
    updatedAt: resultUpdatedAt,
    windows: uniqueWindows,
    balance: null,
    message:
      uniqueWindows.length === 0
        ? "Volcengine Coding Plan returned no active quota windows."
        : null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

const AFP_BUCKETS = [
  { keys: ["AFPFiveHour", "afpFiveHour"], id: "five_hour", label: "5-hour", durationSeconds: 18_000 },
  { keys: ["AFPDaily", "afpDaily"], id: "daily", label: "Daily", durationSeconds: 86_400 },
  { keys: ["AFPWeekly", "afpWeekly"], id: "weekly", label: "Weekly", durationSeconds: 604_800 },
  { keys: ["AFPMonthly", "afpMonthly"], id: "monthly", label: "Monthly", durationSeconds: 2_592_000 },
];

export function normalizeVolcengineAgentUsage(
  payload,
  {
    updatedAt = new Date().toISOString(),
    source = "Volcengine Ark OpenAPI (Agent Plan)",
    sourceKind = "api_key",
  } = {},
) {
  expectAnswer(payload && typeof payload === "object" && !Array.isArray(payload));
  checkVolcMetadataError(payload);

  const result = payload.Result ?? payload.result;
  expectAnswer(
    result &&
      typeof result === "object" &&
      !Array.isArray(result) &&
      (AFP_BUCKETS.some((spec) => spec.keys.some((k) => Object.hasOwn(result, k))) ||
        Object.hasOwn(result, "PlanType") ||
        Object.hasOwn(result, "PlanName")),
  );

  const windows = [];
  for (const spec of AFP_BUCKETS) {
    const bucket = spec.keys.map((k) => result[k]).find((v) => v && typeof v === "object");
    if (!bucket) continue;
    const quota = numberOrNull(bucket.Quota ?? bucket.quota);
    // Tier excludes windows whose Quota is null or <= 0.
    if (quota === null || quota <= 0) continue;
    const used = Math.max(0, numberOrNull(bucket.Used ?? bucket.used) ?? 0);
    const usedPercent = clampPercent((used / quota) * 100);
    if (usedPercent === null) continue;
    windows.push({
      id: spec.id,
      label: spec.label,
      durationSeconds: spec.durationSeconds,
      usedPercent,
      used,
      limit: quota,
      remaining: Math.max(0, quota - used),
      resetsAt: parseTimestampIso(bucket.ResetTime ?? bucket.resetTime ?? bucket.reset_time),
    });
  }

  const plan =
    cleanPlanLabel(
      result.PlanType ??
        result.planType ??
        result.PlanName ??
        result.planName ??
        result.ProductName ??
        result.productName,
    ) || "Agent Plan";

  return {
    id: VOLCENGINE.id,
    name: VOLCENGINE.name,
    shortName: VOLCENGINE.shortName,
    accent: VOLCENGINE.accent,
    state: "ready",
    plan,
    source,
    sourceKind,
    host: hostname(),
    updatedAt,
    windows,
    balance: null,
    message:
      windows.length === 0
        ? "Volcengine Agent Plan returned no active quota windows."
        : null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

export function normalizeArkCliUsage(
  payload,
  {
    updatedAt = new Date().toISOString(),
    source = "Volcengine arkcli",
    sourceKind = "cli",
  } = {},
) {
  expectAnswer(payload && typeof payload === "object" && !Array.isArray(payload));

  if (String(payload?.viewer?.auth_method ?? "").trim().toLowerCase() === "none") {
    return {
      ...providerError(
        VOLCENGINE,
        new Error("arkcli is not signed in. Run arkcli login."),
        source,
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      tokenUsage: null,
      tokenEstimates: [],
    };
  }

  const items = Array.isArray(payload.items) ? payload.items : null;
  expectAnswer(items !== null);

  const subscribed = items.filter((item) => item && item.subscribed === true);
  const multiProduct = subscribed.length > 1;
  const windows = [];
  const planParts = [];

  subscribed.forEach((item, index) => {
    const product = String(item.product ?? "").trim().toLowerCase();
    const productTitle =
      product === "agent-plan"
        ? "Agent Plan"
        : product === "coding-plan"
          ? "Coding Plan"
          : product || `Plan ${index + 1}`;
    const tier = typeof item.tier === "string" && item.tier.trim() ? item.tier.trim() : null;
    planParts.push(tier ? `${productTitle} ${tier}` : productTitle);

    const idPrefix = multiProduct
      ? `${product.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || `plan_${index}`}_`
      : "";

    const periods = Array.isArray(item.periods) ? item.periods : [];
    const productWindows = [];
    for (const period of periods) {
      if (!period || typeof period !== "object") continue;
      const descriptor = mapCodingLevel(period.label);
      if (!descriptor) continue;

      const rawPercent = numberOrNull(period.percent);
      const rawTotal = numberOrNull(period.total);
      let rawUsed = numberOrNull(period.used);

      // After reset, arkcli omits `used`: treat missing `used` as 0 ONLY when
      // `percent === 0`; if both `total` and `used` are absent, accept percentage-only.
      if (rawUsed === null && rawPercent === 0 && rawTotal !== null && rawTotal > 0) {
        rawUsed = 0;
      }

      const usedPercent =
        rawPercent !== null
          ? clampPercent(rawPercent)
          : rawUsed !== null && rawTotal !== null && rawTotal > 0
            ? clampPercent((Math.max(0, rawUsed) / rawTotal) * 100)
            : null;
      if (usedPercent === null) continue;

      const limit = rawTotal !== null && rawTotal > 0 ? rawTotal : null;
      const used = rawUsed !== null ? Math.max(0, rawUsed) : null;
      const remaining =
        limit !== null && used !== null ? Math.max(0, limit - used) : null;

      productWindows.push({
        id: `${idPrefix}${descriptor.id}`,
        label: multiProduct ? `${productTitle} · ${descriptor.label}` : descriptor.label,
        durationSeconds: descriptor.durationSeconds,
        usedPercent,
        used,
        limit,
        remaining,
        resetsAt: parseTimestampIso(period.reset_at ?? period.resetAt),
        ...(multiProduct ? { group: productTitle, groupRank: index } : {}),
      });
    }
    productWindows.sort((a, b) => a.durationSeconds - b.durationSeconds);
    windows.push(...productWindows);
  });

  return {
    id: VOLCENGINE.id,
    name: VOLCENGINE.name,
    shortName: VOLCENGINE.shortName,
    accent: VOLCENGINE.accent,
    state: "ready",
    plan: planParts.length ? planParts.join(" + ") : "Ark Plan",
    source,
    sourceKind,
    host: hostname(),
    updatedAt,
    windows,
    balance: null,
    message:
      subscribed.length === 0
        ? "No subscribed Volcengine Ark plans reported by arkcli."
        : null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function hasSignedPair(ak, sk) {
  return Boolean(/^AKLT/i.test(ak || "") && sk);
}

function isExecutableFile(filePath, accessFn = accessSync) {
  try {
    accessFn(filePath, constants.X_OK);
    return true;
  } catch {
    // Path missing or not executable.
    return false;
  }
}

function discoverArkCliBinary(env, { accessFn = accessSync } = {}) {
  const explicit = env?.USAGE_HUB_ARKCLI_BIN?.trim();
  if (explicit) return { path: explicit, explicit: true };

  const pathDirs = String(env?.PATH || "")
    .split(delimiter)
    .filter(Boolean);
  const candidates = [
    ...pathDirs,
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  const seen = new Set();
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const full = join(dir, "arkcli");
    if (isExecutableFile(full, accessFn)) {
      return { path: full, explicit: false };
    }
  }
  return null;
}

export function isVolcengineConfigured(env = process.env) {
  const ak = env?.VOLCENGINE_ACCESS_KEY_ID?.trim() || "";
  const sk = env?.VOLCENGINE_SECRET_ACCESS_KEY?.trim() || "";
  const agentAk = env?.VOLCENGINE_AGENT_ACCESS_KEY_ID?.trim() || "";
  const agentSk = env?.VOLCENGINE_AGENT_SECRET_ACCESS_KEY?.trim() || "";
  return (
    hasSignedPair(ak, sk) ||
    hasSignedPair(agentAk, agentSk) ||
    Boolean(env?.USAGE_HUB_ARKCLI_BIN?.trim())
  );
}

function runArkCliCommand(binary, env, { execFileImpl = null, timeoutMs = ARKCLI_TIMEOUT_MS } = {}) {
  // NEVER pass --product: upstream arkcli falsely reports subscribed: true
  // with 0 usage for unpurchased plans when --product is supplied.
  const args = ["usage", "plan", "--format", "json"];
  const safeEnv = {
    ...clientEnvironment(env, ["XDG_CONFIG_HOME", "ARKCLI_CONFIG_DIR"]),
    ARKCLI_NO_UPDATE_NOTIFIER: "1",
  };

  if (typeof execFileImpl === "function") {
    return execFileImpl(binary, args, {
      cwd: tmpdir(),
      env: safeEnv,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: ARKCLI_MAX_STDOUT_BYTES,
    }).then((result) => {
      const stdout = typeof result === "string" ? result : String(result?.stdout ?? "");
      if (Buffer.byteLength(stdout, "utf8") > ARKCLI_MAX_STDOUT_BYTES) {
        throw new Error("arkcli produced more output than expected.");
      }
      return stdout;
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: tmpdir(),
      env: safeEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      ...TOOL_PROCESS,
    });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    function finish(error, output) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(output);
    }

    function abort(reason) {
      if (child.pid) killTool(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish(new Error(`arkcli usage failed: ${reason}`));
    }

    const timer = setTimeout(
      abort,
      timeoutMs,
      `no answer within ${Math.round(timeoutMs / 1000)} seconds`,
    );

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (settled) return;
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes > ARKCLI_MAX_STDOUT_BYTES) {
        abort("output exceeded 1 MiB limit");
        return;
      }
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      if (settled) return;
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (stderrBytes + chunkBytes <= ARKCLI_MAX_STDERR_BYTES) {
        stderr += chunk;
        stderrBytes += chunkBytes;
      }
    });

    child.on("error", (err) => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish(
        Object.assign(
          new Error(`arkcli usage failed: ${sanitizeErrorText(err.message)}`),
          err,
        ),
      );
    });

    child.on("close", (code, signal) => {
      if (code === 0) return finish(null, stdout);
      const detail =
        sanitizeErrorText(stripTerminalStyling(stderr || stdout), 160) ||
        (signal ? `ended by ${signal}` : `exit code ${code}`);
      finish(new Error(`arkcli usage failed: ${detail}`));
    });
  });
}

function needsSetup(message, source, updatedAt) {
  return {
    ...providerError(VOLCENGINE, new Error(message), source, updatedAt),
    state: "needs_configuration",
    retryable: false,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function prefixPoolWindows(windows, prefix, group, groupRank) {
  return windows.map((w) => ({
    ...w,
    id: `${prefix}_${w.id}`,
    label: `${group} · ${w.label}`,
    group,
    groupRank,
  }));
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

export async function collectVolcengineUsage(env = process.env, options = {}) {
  const updatedAt = options.updatedAt || new Date().toISOString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? OPENAPI_TIMEOUT_MS;
  const region = env?.VOLCENGINE_REGION?.trim() || DEFAULT_REGION;

  const codingAk = env?.VOLCENGINE_ACCESS_KEY_ID?.trim() || "";
  const codingSk = env?.VOLCENGINE_SECRET_ACCESS_KEY?.trim() || "";
  const explicitAgentAk = env?.VOLCENGINE_AGENT_ACCESS_KEY_ID?.trim() || "";
  const explicitAgentSk = env?.VOLCENGINE_AGENT_SECRET_ACCESS_KEY?.trim() || "";

  const codingSigned = hasSignedPair(codingAk, codingSk);
  const explicitAgentSigned = hasSignedPair(explicitAgentAk, explicitAgentSk);

  // Lane A: Signed OpenAPI (AKLT... AK + SK, 100% passive/read-only)
  if (codingSigned || explicitAgentSigned) {
    for (const [label, value] of [
      ["VOLCENGINE_ACCESS_KEY_ID", codingAk],
      ["VOLCENGINE_SECRET_ACCESS_KEY", codingSk],
      ["VOLCENGINE_AGENT_ACCESS_KEY_ID", explicitAgentAk],
      ["VOLCENGINE_AGENT_SECRET_ACCESS_KEY", explicitAgentSk],
      ["VOLCENGINE_REGION", region],
    ]) {
      if (value && !isSafeHeaderValue(value)) {
        return needsSetup(
          `${label} contains invalid characters.`,
          "Volcengine Ark OpenAPI",
          updatedAt,
        );
      }
    }

    const callOpenApi = async (action, ak, sk) => {
      const signed = signVolcengineRequest({
        accessKeyId: ak,
        secretAccessKey: sk,
        action,
        region,
        now: options.now ? new Date(options.now) : new Date(),
      });
      return fetchProviderJson(
        signed.url,
        {
          method: signed.method,
          headers: signed.headers,
          body: signed.body,
        },
        { timeoutMs, fetchImpl },
      );
    };

    const agentAk = explicitAgentSigned ? explicitAgentAk : codingAk;
    const agentSk = explicitAgentSigned ? explicitAgentSk : codingSk;
    const agentExplicit = explicitAgentSigned;

    const [codingOutcome, agentOutcome] = await Promise.allSettled([
      codingSigned
        ? callOpenApi("GetCodingPlanUsage", codingAk, codingSk).then((body) =>
            normalizeVolcengineCodingUsage(body, { updatedAt }),
          )
        : Promise.resolve(null),
      callOpenApi("GetAFPUsage", agentAk, agentSk).then((body) =>
        normalizeVolcengineAgentUsage(body, { updatedAt }),
      ),
    ]);

    const codingCard = codingOutcome.status === "fulfilled" ? codingOutcome.value : null;
    const codingError = codingOutcome.status === "rejected" ? codingOutcome.reason : null;

    let agentCard = agentOutcome.status === "fulfilled" ? agentOutcome.value : null;
    let agentError = agentOutcome.status === "rejected" ? agentOutcome.reason : null;

    // Inherited AK/SK: 401/403/404 on Agent Plan silently means Coding-only account.
    // 429, 5xx, and transport/timeout errors are preserved so an existing Agent Plan isn't erased.
    if (
      agentError &&
      !agentExplicit &&
      (agentError.status === 401 || agentError.status === 403 || agentError.status === 404)
    ) {
      agentCard = null;
      agentError = null;
    }

    if (codingCard && agentCard) {
      const hasCodingWindows = codingCard.windows.length > 0;
      const hasAgentWindows = agentCard.windows.length > 0;
      const windows =
        hasCodingWindows && hasAgentWindows
          ? [
              ...prefixPoolWindows(codingCard.windows, "coding", "Coding Plan", 0),
              ...prefixPoolWindows(agentCard.windows, "agent", "Agent Plan", 1),
            ]
          : [...codingCard.windows, ...agentCard.windows];
      return {
        ...codingCard,
        plan: [codingCard.plan, agentCard.plan].filter(Boolean).join(" + "),
        source: "Volcengine Ark OpenAPI",
        windows,
        message: null,
      };
    }

    const activeSecrets = [codingAk, codingSk, explicitAgentAk, explicitAgentSk].filter(Boolean);
    if (codingCard) {
      if (agentError) {
        // Preserve 429/5xx/timeout warning on inherited or explicit Agent Plan.
        const detail =
          sanitizeErrorText(redactSecrets(agentError.message, activeSecrets)) || "unavailable";
        return withRetryAfter(
          {
            ...codingCard,
            message: `Agent Plan quota check failed (${detail}); showing Coding Plan usage.`,
            agentError: detail,
          },
          agentError,
        );
      }
      return codingCard;
    }

    if (agentCard) {
      if (codingError) {
        const detail =
          sanitizeErrorText(redactSecrets(codingError.message, activeSecrets)) || "unavailable";
        return withRetryAfter(
          {
            ...agentCard,
            message: `Coding Plan quota check failed (${detail}); showing Agent Plan usage.`,
          },
          codingError,
        );
      }
      return agentCard;
    }

    const finalError = codingError || agentError || new Error("Volcengine OpenAPI request failed");
    const safeMessage =
      sanitizeErrorText(redactSecrets(finalError.message, activeSecrets)) ||
      "Volcengine OpenAPI request failed";
    const safeError = Object.assign(new Error(safeMessage), finalError, { message: safeMessage });
    return withRetryAfter(
      {
        ...providerError(VOLCENGINE, safeError, "Volcengine Ark OpenAPI", updatedAt),
        tokenUsage: null,
        tokenEstimates: [],
      },
      finalError,
    );
  }

  // Reject partial/non-AKLT key config explicitly without issuing any billable chat probe.
  if (codingAk || codingSk || explicitAgentAk || explicitAgentSk) {
    return needsSetup(
      "Volcengine OpenAPI quota requires an AKLT... Access Key ID and Secret Access Key (passive read-only; chat completion probes are disabled).",
      "Volcengine Ark OpenAPI",
      updatedAt,
    );
  }

  // Lane B: Clean arkcli CLI mode
  const discovered = options.execFileImpl
    ? { path: env?.USAGE_HUB_ARKCLI_BIN?.trim() || "arkcli", explicit: Boolean(env?.USAGE_HUB_ARKCLI_BIN?.trim()) }
    : discoverArkCliBinary(env, options);

  if (!discovered) {
    return needsSetup(
      "Configure VOLCENGINE_ACCESS_KEY_ID / VOLCENGINE_SECRET_ACCESS_KEY (AKLT...) or install arkcli.",
      "Waiting for Volcengine Ark credentials",
      updatedAt,
    );
  }

  try {
    const raw = await runArkCliCommand(discovered.path, env, {
      execFileImpl: options.execFileImpl,
      timeoutMs: options.cliTimeoutMs ?? ARKCLI_TIMEOUT_MS,
    });
    let parsed;
    try {
      parsed = JSON.parse(stripTerminalStyling(raw));
    } catch {
      throw new Error("arkcli returned output that could not be parsed as JSON.");
    }
    return normalizeArkCliUsage(parsed, { updatedAt });
  } catch (error) {
    const wrongPath = discovered.explicit
      ? notAProgram(error, "USAGE_HUB_ARKCLI_BIN")
      : null;
    if (wrongPath) {
      return needsSetup(wrongPath, "Volcengine arkcli", updatedAt);
    }
    const safeError = Object.assign(
      new Error(sanitizeErrorText(error?.message) || "arkcli usage failed"),
      error,
    );
    return {
      ...providerError(VOLCENGINE, safeError, "Volcengine arkcli", updatedAt),
      tokenUsage: null,
      tokenEstimates: [],
    };
  }
}
