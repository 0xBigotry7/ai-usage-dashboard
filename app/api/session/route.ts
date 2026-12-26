import {
  expiredViewerCookie,
  isSameOriginRequest,
  isViewCodeConfigured,
  isViewerAuthorized,
  readBoundedText,
  validateViewCode,
  viewerCookie,
} from "../../../lib/remote-auth";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Tells the page whether this browser already holds a valid session. */
export async function GET(request: Request) {
  return Response.json(
    { authenticated: await isViewerAuthorized(request) },
    { headers: NO_STORE },
  );
}

// A view code is a few dozen characters. Nothing longer is taken in.
const MAX_BODY_BYTES = 1024;

// Per-isolate brute-force throttle on failed guesses. Bounded so spoofed or
// rotating clients cannot grow memory unboundedly.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 10;
const RATE_LIMIT_MAX_KEYS = 1_000;
const failedAttempts = new Map<string, number[]>();

function clientRateKey(request: Request) {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

function pruneAttempts(timestamps: number[], nowMs: number) {
  const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
  let firstRecent = 0;
  while (firstRecent < timestamps.length && timestamps[firstRecent] <= cutoff) {
    firstRecent += 1;
  }
  return firstRecent === 0 ? timestamps : timestamps.slice(firstRecent);
}

function retryAfterSeconds(key: string, nowMs: number) {
  const existing = failedAttempts.get(key);
  if (!existing) return 0;
  const recent = pruneAttempts(existing, nowMs);
  if (recent.length === 0) {
    failedAttempts.delete(key);
    return 0;
  }
  if (recent !== existing) failedAttempts.set(key, recent);
  if (recent.length < RATE_LIMIT_MAX_FAILURES) return 0;
  return Math.max(
    1,
    Math.ceil((recent[0] + RATE_LIMIT_WINDOW_MS - nowMs) / 1000),
  );
}

function recordFailedAttempt(key: string, nowMs: number) {
  if (!failedAttempts.has(key) && failedAttempts.size >= RATE_LIMIT_MAX_KEYS) {
    for (const [entryKey, entryTimes] of failedAttempts) {
      if (pruneAttempts(entryTimes, nowMs).length === 0) {
        failedAttempts.delete(entryKey);
      }
    }
    if (failedAttempts.size >= RATE_LIMIT_MAX_KEYS) {
      const oldestKey = failedAttempts.keys().next().value;
      if (oldestKey !== undefined) failedAttempts.delete(oldestKey);
    }
  }
  const recent = pruneAttempts(failedAttempts.get(key) || [], nowMs);
  recent.push(nowMs);
  failedAttempts.set(key, recent);
}

function refusal(
  error: string,
  status: number,
  extraHeaders?: Record<string, string>,
) {
  return Response.json(
    { error },
    { status, headers: { ...NO_STORE, ...extraHeaders } },
  );
}

/** Trades the view code for a session cookie. */
export async function POST(request: Request) {
  // Both would end in a sign-in that cannot work, however right the code is.
  // Say so instead of "incorrect code".
  if (!isViewCodeConfigured()) return refusal("view_code_not_configured", 503);
  const { protocol, hostname } = new URL(request.url);
  // Browsers keep a Secure cookie only over HTTPS, or on this computer.
  if (
    protocol === "http:" &&
    hostname !== "localhost" &&
    !hostname.endsWith(".localhost") &&
    hostname !== "127.0.0.1" &&
    hostname !== "[::1]"
  ) {
    return refusal("https_required", 400);
  }
  if (!isSameOriginRequest(request)) {
    return refusal("origin_not_allowed", 403);
  }
  // Only the page's own request. A form on another site can post text or
  // form fields without asking first, but not this content type.
  if (!/^application\/json\b/i.test(request.headers.get("content-type") || "")) {
    return refusal("json_required", 415);
  }
  const body = await readBoundedText(request, MAX_BODY_BYTES);
  if (!body.ok) {
    return refusal(
      body.error === "payload_too_large" ? "payload_too_large" : "invalid_json",
      body.error === "payload_too_large" ? 413 : 400,
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.text);
  } catch {
    return refusal("invalid_json", 400);
  }
  const rateKey = clientRateKey(request);
  const nowMs = Date.now();
  const waitSeconds = retryAfterSeconds(rateKey, nowMs);
  if (waitSeconds > 0) {
    return refusal("too_many_attempts", 429, {
      "Retry-After": String(waitSeconds),
    });
  }
  // A body of null, an array, or a non-string code is a wrong code, not a crash.
  const submitted =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as { code?: unknown }).code
      : undefined;
  const code = typeof submitted === "string" ? submitted.trim() : "";
  if (!(await validateViewCode(code))) {
    recordFailedAttempt(rateKey, nowMs);
    return refusal("invalid_view_code", 401);
  }
  failedAttempts.delete(rateKey);
  return Response.json(
    { authenticated: true },
    {
      headers: {
        ...NO_STORE,
        "Set-Cookie": await viewerCookie(),
      },
    },
  );
}

/**
 * Signs this browser out by clearing its cookie. A cookie copied elsewhere
 * stays valid until VIEW_TOKEN is changed; see lib/remote-auth.ts.
 */
export async function DELETE(request?: Request) {
  if (request && !isSameOriginRequest(request)) {
    return refusal("origin_not_allowed", 403);
  }
  return Response.json(
    { authenticated: false },
    {
      headers: {
        ...NO_STORE,
        "Set-Cookie": expiredViewerCookie(),
      },
    },
  );
}
