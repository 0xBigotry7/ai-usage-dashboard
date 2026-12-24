import { useEffect, useState } from "react";
import { REFRESH_SECONDS } from "../../lib/usage-load";

// Before the first load there is no time to count to yet.
function secondsUntil(deadline: number | null) {
  return deadline === null
    ? REFRESH_SECONDS
    : Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
}

/**
 * Seconds until the next automatic load. Owns its 1s ticker so the rest of the
 * tree does not re-render every second; mount it with the deadline as `key` so
 * a new deadline starts from its own figure.
 */
export function RefreshCountdown({ deadline }: { deadline: number | null }) {
  const [secondsLeft, setSecondsLeft] = useState(() => secondsUntil(deadline));
  useEffect(() => {
    if (deadline === null) return;
    const timer = window.setInterval(
      () => setSecondsLeft(secondsUntil(deadline)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [deadline]);
  return <>{secondsLeft}s</>;
}
