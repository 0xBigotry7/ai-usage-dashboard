export const CLOUD_TIMEOUT_MS = 15_000;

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
        const reason = error?.name === "TimeoutError"
          ? `no answer within ${CLOUD_TIMEOUT_MS / 1000} seconds`
          : error?.message || "unknown error";
        if (reason !== status.error) warn(`${label} failed: ${reason}`);
        status.error = reason;
        failures += 1;
        nextAttemptAt = now() + Math.min(30, 2 ** failures) * 60_000;
      } finally {
        running = false;
      }
    },
  };
}
