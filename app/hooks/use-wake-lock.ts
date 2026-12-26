import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

const WAKE_LOCK_KEY = "ai-usage-dashboard.display.awake";

type WakeLockSentinelLike = {
  released: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
};

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
};

const subscribeToNothing = () => () => {};

function rememberWanted(wanted: boolean) {
  try {
    if (wanted) window.localStorage.setItem(WAKE_LOCK_KEY, "on");
    else window.localStorage.removeItem(WAKE_LOCK_KEY);
  } catch {
    // Storage is full or blocked: the choice still holds until the page closes.
  }
}

function readWanted() {
  try {
    return window.localStorage.getItem(WAKE_LOCK_KEY) === "on";
  } catch {
    // Storage blocked: nothing was remembered.
    return false;
  }
}

function releaseQuietly(sentinel: WakeLockSentinelLike | null) {
  if (!sentinel || sentinel.released) return Promise.resolve();
  return Promise.resolve()
    .then(() => sentinel.release())
    .catch(() => {});
}

/**
 * Screen wake lock for the dedicated display: user-toggled, remembered in this
 * browser so a kiosk that restarts stays awake, re-acquired when the tab
 * becomes visible again, and released on unmount.
 *
 * Two facts are kept apart: whether the user wants the screen on, and whether
 * a lock is held right now. The browser drops the lock whenever it likes, and
 * only the first fact survives that.
 */
export function useWakeLock() {
  const [wakeLockActive, setWakeLockActive] = useState(false);
  // False where there is no Wake Lock API: an old browser, or plain http on
  // another computer's address. Known only in the browser.
  const wakeLockSupported = useSyncExternalStore(
    subscribeToNothing,
    () =>
      typeof navigator !== "undefined" &&
      typeof (navigator as NavigatorWithWakeLock).wakeLock?.request ===
        "function",
    () => true,
  );
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const wakeLockWantedRef = useRef(false);
  const requestInFlightRef = useRef<Promise<boolean> | null>(null);
  const mountedRef = useRef(true);

  const acquireWakeLock = useCallback(async () => {
    if (wakeLockRef.current && !wakeLockRef.current.released) return true;
    if (requestInFlightRef.current) return requestInFlightRef.current;
    const wakeLock =
      typeof navigator !== "undefined"
        ? (navigator as NavigatorWithWakeLock).wakeLock
        : undefined;
    if (typeof wakeLock?.request !== "function") return false;
    const attempt = (async () => {
      try {
        const sentinel = await wakeLock.request("screen");
        // If the component unmounted, the user switched Awake off, or another
        // sentinel won while this request was pending, release immediately so
        // no orphaned lock stays pinned on the device.
        if (
          !mountedRef.current ||
          !wakeLockWantedRef.current ||
          wakeLockRef.current ||
          sentinel.released
        ) {
          void releaseQuietly(sentinel);
          return wakeLockRef.current !== null && !wakeLockRef.current.released;
        }
        wakeLockRef.current = sentinel;
        setWakeLockActive(true);
        // The browser can release the lock on its own (tab hidden, battery);
        // mirror that into state without triggering a tight re-acquire loop.
        sentinel.addEventListener?.("release", () => {
          if (wakeLockRef.current === sentinel) {
            wakeLockRef.current = null;
            if (mountedRef.current) setWakeLockActive(false);
          }
        });
        return true;
      } catch {
        // A crossing request may have been granted, and that lock is still on.
        return wakeLockRef.current !== null && !wakeLockRef.current.released;
      }
    })();
    const settled = attempt.finally(() => {
      if (requestInFlightRef.current === settled) {
        requestInFlightRef.current = null;
      }
    });
    requestInFlightRef.current = settled;
    return settled;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    wakeLockWantedRef.current = readWanted();
    if (
      wakeLockWantedRef.current &&
      document.visibilityState === "visible" &&
      !wakeLockRef.current
    ) {
      void acquireWakeLock();
    }
    const handleVisibility = () => {
      if (
        document.visibilityState === "visible" &&
        wakeLockWantedRef.current &&
        !wakeLockRef.current
      ) {
        void acquireWakeLock();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      mountedRef.current = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      const sentinel = wakeLockRef.current;
      wakeLockRef.current = null;
      void releaseQuietly(sentinel);
    };
  }, [acquireWakeLock]);

  const toggleWakeLock = useCallback(async () => {
    // Go by the live or wanted-in-flight lock, which is what the button
    // reflects. After the browser dropped a lock, clicking means "on again".
    if (
      wakeLockRef.current ||
      (requestInFlightRef.current && wakeLockWantedRef.current)
    ) {
      wakeLockWantedRef.current = false;
      const sentinel = wakeLockRef.current;
      wakeLockRef.current = null;
      setWakeLockActive(false);
      rememberWanted(false);
      await releaseQuietly(sentinel);
      return;
    }
    wakeLockWantedRef.current = true;
    const acquired = await acquireWakeLock();
    if (!mountedRef.current) return;
    if (!acquired || !wakeLockWantedRef.current) {
      wakeLockWantedRef.current = false;
      return;
    }
    rememberWanted(true);
  }, [acquireWakeLock]);

  return { wakeLockActive, wakeLockSupported, toggleWakeLock };
}
