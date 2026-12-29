import { sleepWatch, WAKE_GRACE_MS } from "./sleep-watch.mjs";

export const CLOUD_TIMEOUT_MS = 15_000;

const MAX_ERROR_LENGTH = 240;
const LINE_BREAKS = /\s*[\r\n]\s*|\t+/g;
const UNSEEN = /[\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;

// Scrub secrets, session cookies, URL credentials, and local filesystem paths
// before an error reaches logs or the /api/usage snapshot.
const REDACTIONS = [
  [/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@"],
  [
    /([?&](?:token|key|api[_-]?key|secret|code|password|auth|access_token)=)[^&\s#]+/gi,
    "$1[redacted]",
  ],
  [/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted]"],
  [/\b(?:ai_usage_dashboard_session|session(?:_id)?)=[^;\s]+/gi, "[redacted]"],
  [
    /\b(?:sk|pk|rk)-[\w-]{8,}|\bgh[opsur]_\w{20,}|\bgithub_pat_\w{20,}|\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]+)?|\b[0-9a-f]{32,}\b/gi,
    "[redacted]",
  ],
  [
    /(?:file:\/\/|(?<![\w./~-]))(?:~|\/(?:Users|home|root|private|var|tmp|opt|usr|mnt|Volumes|Applications|Library|System))\/[^\s"'`,;:)]*|\b[A-Za-z]:\\[^\s"'`,;)]*/g,
    "[path]",
  ],
];

export function redactCloudError(error) {
  if (error?.name === "TimeoutError") {
    return `no answer within ${CLOUD_TIMEOUT_MS / 1000} seconds`;
  }
  let message =
    typeof error?.message === "string" && error.message.trim()
      ? error.message
      : "unknown error";
  const causeCode = error?.cause?.code;
  if (
    message === "fetch failed" &&
    typeof causeCode === "string" &&
    /^[A-Z0-9_]+$/i.test(causeCode)
  ) {
    message = `fetch failed (${causeCode.toUpperCase()})`;
  }
  let cleaned = message.replace(LINE_BREAKS, " ").replace(UNSEEN, "");
  for (const [pattern, replacement] of REDACTIONS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  cleaned = cleaned.trim().slice(0, MAX_ERROR_LENGTH);
  return cleaned || "unknown error";
}

// Only the hosted viewer uses these hints. Never forward the response body,
// cookies, challenge contents or arbitrary header text to a log or card.
export class ViewerHttpError extends Error {
  constructor(response, operation) {
    const challenge = response.headers.get("cf-mitigated") === "challenge";
    const label = operation === "read" ? "Cloud snapshot" : "Cloud view-code verification";
    super(`${label} returned HTTP ${response.status}${challenge ? " (challenge)" : ""}`);
    this.operation = operation;
    this.status = response.status;
    this.challenge = challenge;
    this.retryAfter = response.headers.get("retry-after")?.trim();
  }

  retryAt(now) {
    if (!this.retryAfter) return 0;
    const at = /^\d+(?:\.\d+)?$/.test(this.retryAfter)
      ? now + Number(this.retryAfter) * 1000
      : /^[A-Za-z]{3,9}[, ]/.test(this.retryAfter) ? Date.parse(this.retryAfter) : 0;
    return Number.isFinite(at) && at > now && at <= 8.64e15 ? at : 0;
  }
}

function viewerFailure(error, hasReading) {
  if (error instanceof ViewerHttpError) {
    if (error.challenge) return "challenge";
    if (error.status === 429) return "rate_limit";
    if (error.status === 408 || error.status >= 500) return "unavailable";
    if (error.operation === "login" || error.status === 401) return "session";
    if (error.status === 403 && hasReading) return "read_denied";
    return "http";
  }
  if (error?.name === "TimeoutError" || error?.message === "fetch failed" ||
      error?.cause?.code?.startsWith?.("UND_ERR_")) return "network";
  return "invalid";
}

// One direction per channel. The push path and rejected logins keep the long
// backoff. A reader that was working needs a chance to recover within the
// freshness window. Only unanswered requests can skip backoff after sleep.
export function cloudChannel(label, action, {
  now = Date.now, warn = console.warn, viewer = false, watch = sleepWatch,
} = {}) {
  const status = { okAt: null, error: null };
  let failures = 0;
  let nextAttemptAt = 0;
  let notBefore = 0;
  let attemptedAt = 0;
  let running = false;
  return {
    status,
    get running() { return running; },
    async run({ force = false } = {}, ...details) {
      const start = now();
      if (running || start < notBefore) return;
      if (!force && start < nextAttemptAt &&
          !(status.kind === "network" && watch.sleptSince(attemptedAt))) return;
      attemptedAt = start;
      running = true;
      try {
        await action(...details);
        status.okAt = new Date(now()).toISOString();
        status.error = null;
        failures = 0;
        nextAttemptAt = notBefore = 0;
        delete status.kind;
        delete status.retryAt;
        delete status.failures;
      } catch (error) {
        if (viewer && error?.name === "AbortError") return;
        const reason = redactCloudError(error);
        if (reason !== status.error) warn(`${label} failed: ${reason}`);
        status.error = reason;
        failures += 1;
        const time = now();
        const kind = viewer && viewerFailure(error, status.okAt !== null);
        const cap = ["network", "read_denied", "unavailable"].includes(kind) ? 5 : 30;
        const backoff = Math.min(cap, 2 ** Math.min(failures, 5)) * 60_000;
        notBefore = error instanceof ViewerHttpError ? error.retryAt(time) : 0;
        if (kind === "rate_limit" || kind === "challenge") {
          notBefore = Math.max(notBefore, time + backoff);
        }
        const waking = kind === "network" && watch.sleptSince(start - WAKE_GRACE_MS);
        nextAttemptAt = Math.max(notBefore, time + (waking ? 10_000 : backoff));
        if (viewer) {
          status.kind = kind;
          status.failures = failures;
          status.retryAt = new Date(nextAttemptAt).toISOString();
        }
      } finally {
        running = false;
      }
      return true;
    },
  };
}
