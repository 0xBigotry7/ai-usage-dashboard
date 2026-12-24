import { useCallback, useEffect, useRef, useState } from "react";
import {
  HISTORY_REFRESH_MS,
  LOCAL_COLLECTOR,
  requestHistory,
  requestUsage,
  type LoadFailure,
} from "../../lib/usage-load";
import type { HistoryPoint, UsagePayload } from "../../lib/usage-types";

export const REFRESH_SECONDS = 60;
// How often ages and staleness are re-evaluated between loads.
const CLOCK_TICK_MS = 30_000;
// The collector may not be up yet when the page opens, and it answers before
// its first round of reads is done, with an empty list. A hosted copy may be
// open before the first upload. Look again soon rather than leave the page
// blank until the next poll, but not for ever.
const STARTING_RETRY_MS = 2_000;
const STARTING_RETRIES = 30;

// On this computer the page reads the collector directly; anywhere else it is
// the hosted copy and reads its own API.
function getApiBase() {
  return window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1"
    ? LOCAL_COLLECTOR
    : "";
}

/**
 * Owns loading the usage snapshot and history: the initial deferred fetch,
 * the 60s poll, stale-response protection (sequence guard + abort), the
 * visibility-triggered refetch, and the cloud view-code lock state.
 *
 * `now` ticks on its own, so "5m ago" keeps counting and a card turns stale
 * even while the collector cannot be reached and no new data arrives.
 */
export function useUsageData() {
  const [data, setData] = useState<UsagePayload | null>(null);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [locked, setLocked] = useState(false);
  // Known only in the browser; the server renders the local wording.
  const [hosted, setHosted] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // Loads in a row that brought no readings.
  const [emptyLoads, setEmptyLoads] = useState(0);
  const manualLoadRef = useRef(false);
  const loadSequenceRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const lastLoadedAtRef = useRef(0);
  const historyRef = useRef<HistoryPoint[]>([]);
  const historyLoadedAtRef = useRef(0);
  const historyAbortRef = useRef<AbortController | null>(null);

  // History runs beside the usage read and never holds it back: it is the
  // larger answer by far, and the cards do not need it to be drawn.
  const loadHistory = useCallback(async (apiBase: string) => {
    if (historyAbortRef.current) return;
    const controller = new AbortController();
    historyAbortRef.current = controller;
    const known = historyRef.current;
    const answer = await requestHistory({
      apiBase,
      known,
      signal: controller.signal,
    });
    historyAbortRef.current = null;
    if (!answer || controller.signal.aborted) return;
    historyRef.current = answer.points;
    historyLoadedAtRef.current = Date.now();
    setHistory(answer.points);
    // Only a read of the whole period can say whether it was cut short.
    if (!known.length) setHistoryTruncated(answer.truncated);
  }, []);

  /** Resolves to how the read went. */
  const load = useCallback(async (manual = false) => {
    // A slow older response must never overwrite a newer one: bump the
    // sequence, abort the in-flight fetch, and ignore superseded results.
    const sequence = ++loadSequenceRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    if (manual) {
      manualLoadRef.current = true;
      setRefreshing(true);
    }
    const apiBase = getApiBase();
    if (manual || Date.now() - historyLoadedAtRef.current >= HISTORY_REFRESH_MS) {
      void loadHistory(apiBase);
    }
    const answer = await requestUsage({
      apiBase,
      refresh: manual,
      signal: controller.signal,
    });
    if (sequence !== loadSequenceRef.current) return "superseded" as const;
    manualLoadRef.current = false;
    setRefreshing(false);
    if ("locked" in answer) {
      setLocked(true);
      setData(null);
      setFailure(null);
      return "locked" as const;
    }
    if ("failure" in answer) {
      // An HTTP error other than 401 came from behind the gate.
      if (answer.failure.kind === "status") setLocked(false);
      setFailure(answer.failure);
      setEmptyLoads((value) => value + 1);
      return "failed" as const;
    }
    setData(answer.payload);
    setEmptyLoads((value) => (answer.payload.generatedAt ? 0 : value + 1));
    setNow(Date.now());
    setLocked(false);
    setFailure(null);
    lastLoadedAtRef.current = Date.now();
    setRefreshSignal((value) => value + 1);
    return "loaded" as const;
  }, [loadHistory]);

  const signOut = useCallback(async () => {
    // Clears this browser's cookie. If the request fails the cookie stays,
    // and the next load opens the page again.
    await fetch("/api/session", { method: "DELETE" }).catch(() => null);
    historyAbortRef.current?.abort();
    historyRef.current = [];
    historyLoadedAtRef.current = 0;
    setHistory([]);
    await load();
  }, [load]);

  useEffect(() => {
    const initialTimer = window.setTimeout(() => {
      setHosted(!getApiBase());
      void load();
    }, 0);
    const refreshTimer = window.setInterval(() => {
      // A manual refresh can take a while on the collector. Nothing automatic
      // may cut it short and hand back the data from before it. A hidden tab
      // waits: it reads again the moment it is shown.
      if (!manualLoadRef.current && !document.hidden) void load();
    }, REFRESH_SECONDS * 1000);
    const clockTimer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(refreshTimer);
      window.clearInterval(clockTimer);
    };
  }, [load]);

  useEffect(() => {
    if (data?.generatedAt || locked || !emptyLoads || emptyLoads > STARTING_RETRIES) return;
    const timer = window.setTimeout(() => {
      if (!manualLoadRef.current) void load();
    }, STARTING_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [data, locked, emptyLoads, load]);

  useEffect(() => {
    // A wall display or restored tab should show fresh data promptly, but not
    // by cutting off a refresh the user just asked for.
    const handleVisibility = () => {
      if (
        document.visibilityState === "visible" &&
        !manualLoadRef.current &&
        Date.now() - lastLoadedAtRef.current > 30_000
      ) {
        void load();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, [load]);

  return {
    data,
    history,
    historyTruncated,
    failure,
    hosted,
    refreshing,
    refreshSignal,
    now,
    locked,
    load,
    signOut,
  };
}
