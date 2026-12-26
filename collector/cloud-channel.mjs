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

// One direction of cloud sync. It runs beside the rounds, so a hosted
// dashboard that stalls never delays a local reading. A failure is kept for
// the snapshot, logged when it changes rather than on every cycle, and
// followed by a longer wait each time, up to half an hour. A manual refresh
// does not wait: the user has probably just corrected the address or the code.
export function cloudChannel(label, action, { now = Date.now, warn = console.warn } = {}) {
  const status = { okAt: null, error: null };
  let failures = 0;
  let nextAttemptAt = 0;
  let running = false;
  return {
    status,
    async run({ force = false } = {}, ...details) {
      if (running || (!force && now() < nextAttemptAt)) return;
      running = true;
      try {
        await action(...details);
        status.okAt = new Date(now()).toISOString();
        status.error = null;
        failures = 0;
        nextAttemptAt = 0;
      } catch (error) {
        const reason = redactCloudError(error);
        if (reason !== status.error) warn(`${label} failed: ${reason}`);
        status.error = reason;
        failures += 1;
        nextAttemptAt = now() + Math.min(30, 2 ** Math.min(failures, 5)) * 60_000;
      } finally {
        running = false;
      }
    },
  };
}
