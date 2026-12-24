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

const subscribeToNothing = () => () => {};

function rememberWanted(wanted: boolean) {
  try {
    if (wanted) window.localStorage.setItem(WAKE_LOCK_KEY, "on");
    else window.localStorage.removeItem(WAKE_LOCK_KEY);
  } catch {
    // Storage is full or blocked: the choice still holds until the page closes.
  }
}

/**
 * Screen wake lock for the dedicated display: user-toggled, remembered in this
 * browser so a kiosk that restarts stays awake, re-acquired when the browser
 * drops it or the tab becomes visible again, and released on unmount.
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
    () => "wakeLock" in navigator,
    () => true,
  );
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const wakeLockWantedRef = useRef(false);

  const acquireWakeLock = useCallback(async () => {
    const navigatorWithWakeLock = navigator as Navigator & {
      wakeLock?: {
        request: (type: "screen") => Promise<WakeLockSentinelLike>;
      };
    };
    if (!navigatorWithWakeLock.wakeLock) return false;
    try {
      const sentinel = await navigatorWithWakeLock.wakeLock.request("screen");
      if (wakeLockRef.current) {
        // Two requests crossed. Keep one: a lock nobody holds a reference to
        // could never be switched off.
        void sentinel.release();
        return true;
      }
      wakeLockRef.current = sentinel;
      setWakeLockActive(true);
      // The browser can release the lock on its own (tab hidden, battery);
      // mirror that into state so the button never shows a dead lock.
      sentinel.addEventListener?.("release", () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
          setWakeLockActive(false);
        }
      });
      return true;
    } catch {
      // A crossing request may have been granted, and that lock is still on.
      return wakeLockRef.current !== null;
    }
  }, []);

  useEffect(() => {
    try {
      wakeLockWantedRef.current =
        window.localStorage.getItem(WAKE_LOCK_KEY) === "on";
    } catch {
      // Storage blocked: nothing was remembered.
    }
  }, []);

  useEffect(() => {
    // Wanted and not held on a page in view: the page has just opened, or the
    // browser dropped the lock. Ask for it; a refusal ends it there.
    if (
      !wakeLockActive &&
      wakeLockWantedRef.current &&
      document.visibilityState === "visible"
    ) {
      void acquireWakeLock();
    }
  }, [wakeLockActive, acquireWakeLock]);

  useEffect(() => {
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
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, [acquireWakeLock]);

  useEffect(
    () => () => {
      const sentinel = wakeLockRef.current;
      wakeLockRef.current = null;
      if (sentinel && !sentinel.released) void sentinel.release();
    },
    [],
  );

  async function toggleWakeLock() {
    // Go by the lock itself, which is what the button shows. After the browser
    // dropped it, a click means "on again", not "off".
    if (wakeLockRef.current) {
      wakeLockWantedRef.current = false;
      const sentinel = wakeLockRef.current;
      wakeLockRef.current = null;
      setWakeLockActive(false);
      rememberWanted(false);
      if (sentinel && !sentinel.released) await sentinel.release();
      return;
    }
    wakeLockWantedRef.current = await acquireWakeLock();
    if (wakeLockWantedRef.current) rememberWanted(true);
  }

  return { wakeLockActive, wakeLockSupported, toggleWakeLock };
}
