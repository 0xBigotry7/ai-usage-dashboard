import Link from "next/link";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { formatAge, formatClock } from "../../lib/format";
import {
  filterDisplayProviders,
  healthSummary,
  type ResetLookup,
} from "../../lib/provider-selectors";
import { describeLoadFailure, type LoadFailure } from "../../lib/usage-load";
import type { Provider, UsagePayload } from "../../lib/usage-types";
import { useWakeLock } from "../hooks/use-wake-lock";
import { BurnRingsMark } from "./BurnRingsMark";
import { DisplayProviderTile } from "./DisplayProviderTile";
import { RefreshCountdown } from "./RefreshCountdown";

// The layout is drawn for an 800×480 panel and holds down to 480×320. A
// larger screen gets the same drawing enlarged, so it can still be read from
// across the room.
const DESIGN_WIDTH = 800;
const DESIGN_HEIGHT = 480;
const PAGE_SECONDS = 8;
// A page dot is a 24px target. Past this many they no longer fit beside the
// footer's text on a 480px panel, and a counter takes their place.
const MAX_PAGE_DOTS = 6;

const subscribeToNothing = () => () => {};

function fitScreen() {
  const scale = Math.max(
    1,
    Math.min(
      window.innerWidth / DESIGN_WIDTH,
      window.innerHeight / DESIGN_HEIGHT,
    ),
  );
  const width = window.innerWidth / scale;
  const height = window.innerHeight / scale;
  // Three tiles fit a 480px panel, four an 800px one, and a tile needs about
  // 200px. A portrait screen stacks up to three, each at least 150px tall
  // under the header.
  const pageSize =
    height > width
      ? Math.max(1, Math.min(3, Math.floor((height - 80) / 150)))
      : width < 680
        ? 3
        : Math.floor(width / 200);
  return { scale, pageSize };
}

/**
 * The /display view for a small always-on screen. Nothing scrolls: providers
 * are dealt into pages that turn by themselves.
 */
export function DedicatedDisplay({
  data,
  providers,
  allProviders,
  hasProviders,
  resets,
  failure,
  hosted,
  shortcutsEnabled,
  now,
  nextPollAt,
  refreshing,
  warningThreshold,
  onRefresh,
}: {
  data: UsagePayload | null;
  /** Providers currently visible on the dashboard. */
  providers: Provider[];
  /** Every provider in the snapshot, for explicit `?only=` kiosk filters. */
  allProviders?: Provider[];
  /** Whether the payload reported any providers at all, visible or hidden. */
  hasProviders: boolean;
  resets: ResetLookup;
  failure: LoadFailure | null;
  hosted: boolean;
  shortcutsEnabled: boolean;
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
  /** When the next automatic load is due; null before the first one. */
  nextPollAt: number | null;
  /** A refresh the reader asked for is running. */
  refreshing: boolean;
  warningThreshold: number;
  onRefresh: () => void;
}) {
  const [page, setPage] = useState(0);
  const [{ scale, pageSize, measured }, setScreen] = useState({
    scale: 1,
    pageSize: 3,
    measured: false,
  });
  const [paused, setPaused] = useState(false);
  // A reader who is choosing a page, or pointing at a tile, keeps it.
  const [held, setHeld] = useState(false);
  const { wakeLockActive, wakeLockSupported, toggleWakeLock } = useWakeLock();
  const [fullscreen, setFullscreen] = useState(false);
  // Safari on an iPhone has no full screen for a page: no button there.
  const fullscreenAvailable = useSyncExternalStore(
    subscribeToNothing,
    () => Boolean(document.fullscreenEnabled),
    () => true,
  );
  const [clock, setClock] = useState("--:--");
  const [querySearch, setQuerySearch] = useState("");

  useEffect(() => {
    const syncSearch = () => setQuerySearch(window.location.search);
    syncSearch();
    window.addEventListener("popstate", syncSearch);
    return () => window.removeEventListener("popstate", syncSearch);
  }, []);

  useEffect(() => {
    const update = () => setScreen({ ...fitScreen(), measured: true });
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    // With Reduce Motion on, the pages wait for the reader to turn them.
    // Safari < 14 kiosks expose addListener/removeListener instead of EventTarget.
    if (typeof window.matchMedia !== "function") return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const follow = () => setPaused(motion.matches);
    follow();
    if (typeof motion.addEventListener === "function") {
      motion.addEventListener("change", follow);
      return () => motion.removeEventListener("change", follow);
    }
    if (typeof motion.addListener === "function") {
      motion.addListener(follow);
      return () => motion.removeListener(follow);
    }
  }, []);

  useEffect(() => {
    // Each tick is set for the turn of the next minute, so the clock changes
    // with the wall clock and not up to half a minute after it.
    let timer: number;
    const updateClock = () => {
      setClock(formatClock(new Date()));
      timer = window.setTimeout(updateClock, 60_000 - (Date.now() % 60_000));
    };
    updateClock();
    return () => window.clearTimeout(timer);
  }, []);

  const displayProviders = useMemo(
    () => filterDisplayProviders(providers, querySearch, allProviders),
    [providers, querySearch, allProviders],
  );

  const pageCount = Math.max(1, Math.ceil(displayProviders.length / pageSize));
  const activePage = page % pageCount;
  const visible = displayProviders.slice(
    activePage * pageSize,
    (activePage + 1) * pageSize,
  );

  useEffect(() => {
    if (pageCount <= 1 || paused || held) return;
    // Counted from the page now showing, so one the reader picked stays as
    // long as any other.
    const timer = window.setTimeout(
      () => setPage((activePage + 1) % pageCount),
      PAGE_SECONDS * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [activePage, pageCount, paused, held]);

  useEffect(() => {
    const handleFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", handleFullscreen);
    return () =>
      document.removeEventListener("fullscreenchange", handleFullscreen);
  }, []);

  async function toggleFullscreen() {
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
    } else {
      await document.documentElement.requestFullscreen().catch(() => {});
    }
  }

  const health = healthSummary(displayProviders, now);
  const liveCount = health.live + health.remote;
  const problem = failure ? describeLoadFailure(failure, hosted) : null;
  // With a failed load, the tiles show the snapshot from before it.
  const unreachable = Boolean(failure) && Boolean(data);
  const empty = problem
    ? problem
    : !data?.generatedAt
      ? {
          title: "Waiting for the first usage snapshot",
          detail: "Data appears by itself when it arrives.",
        }
      : hasProviders
        ? {
            title: "Every source is hidden",
            detail: "Show at least one under Manage on the dashboard.",
          }
        : {
            title: "No sources connected",
            detail: hosted
              ? "The collector that pushes to this dashboard has no source switched on."
              : "The collector is running, but no source is switched on.",
          };

  return (
    <section
      className="dedicated-display"
      aria-label="External always-on display"
      style={
        measured
          ? ({ "--display-zoom": scale } as React.CSSProperties)
          : undefined
      }
    >
      <header className="display-header">
        <div className="display-brand">
          <span className="brand__signal" aria-hidden="true">
            <BurnRingsMark />
          </span>
          <div>
            <h1>BURNRINGS</h1>
            {/* Read out when the collector goes away or comes back, as the
                alert on the main page is. */}
            <small
              className={problem ? "display-brand__problem" : undefined}
              role="status"
            >
              {problem
                ? problem.title
                : !data?.generatedAt
                  ? displayProviders.length
                    ? "Taking the first readings…"
                    : hosted
                      ? "Waiting for data"
                      : "Waiting for collector"
                  : !displayProviders.length
                    ? "Nothing to show"
                    : health.stale || health.unavailable
                      ? health.text
                      : health.reading
                        ? "Taking the first readings…"
                        : liveCount
                          ? `${liveCount} ${liveCount === 1 ? "source" : "sources"} live`
                          : "No reading yet"}
            </small>
          </div>
        </div>
        <div className="display-clock">
          <strong>{clock}</strong>
          <small>
            refresh in{" "}
            <RefreshCountdown key={nextPollAt} deadline={nextPollAt} />
          </small>
        </div>
        <div className="display-actions" role="group" aria-label="Display controls">
          <button
            type="button"
            className={wakeLockActive ? "is-active" : ""}
            onClick={() => void toggleWakeLock()}
            aria-pressed={wakeLockActive}
            aria-disabled={!wakeLockSupported}
            aria-label="Keep the screen awake"
            title={
              wakeLockSupported
                ? "Keep the screen awake"
                : "This browser cannot keep the screen awake. It needs a recent browser and an https:// or localhost address."
            }
          >
            <i aria-hidden="true">☀</i>
            <span>Awake</span>
          </button>
          {fullscreenAvailable ? (
            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            >
              <i aria-hidden="true">⛶</i>
              <span>{fullscreen ? "Exit full screen" : "Full screen"}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRefresh}
            aria-disabled={refreshing}
            aria-label={refreshing ? "Refreshing" : "Refresh"}
          >
            <i aria-hidden="true">{refreshing ? "···" : "↻"}</i>
            <span>{refreshing ? "Refreshing" : "Refresh"}</span>
          </button>
          <Link href="/" aria-label="Dashboard">
            <i aria-hidden="true">☷</i>
            <span>Dashboard</span>
          </Link>
        </div>
      </header>

      {/* Not a live region: the pages turn every eight seconds, and a screen
          reader would read every tile out again each time. */}
      <div
        className="display-grid"
        id="main-content"
        tabIndex={-1}
        style={
          {
            "--display-columns": Math.max(1, visible.length),
          } as React.CSSProperties
        }
        onPointerEnter={(event) => {
          // A finger never leaves, so only a mouse can hold the page.
          if (event.pointerType === "mouse") setHeld(true);
        }}
        onPointerLeave={() => setHeld(false)}
      >
        {visible.length ? (
          visible.map((provider) => (
            <DisplayProviderTile
              key={provider.id}
              provider={provider}
              resets={resets}
              warningThreshold={warningThreshold}
              unreachable={unreachable}
              now={now}
            />
          ))
        ) : (
          <div className="display-empty">
            <strong>{empty.title}</strong>
            <span>{empty.detail}</span>
          </div>
        )}
      </div>

      <footer className="display-footer">
        <span>
          {data?.generatedAt
            ? `${hosted ? "Last upload" : "Collector checked"} ${formatAge(data.generatedAt, now)}`
            : hosted
              ? "Waiting for the first upload"
              : data
                ? "Connected to local collector"
                : "Connecting to local collector"}
        </span>
        {pageCount > 1 ? (
          <div
            className="display-pager"
            role="group"
            aria-label="Provider pages"
            onFocus={() => setHeld(true)}
            onBlur={() => setHeld(false)}
          >
            <button
              type="button"
              className="display-pager__pause"
              onClick={() => setPaused(!paused)}
              aria-pressed={paused}
              aria-label="Pause page turning"
            >
              {paused ? "▶" : "Ⅱ"}
            </button>
            {pageCount > MAX_PAGE_DOTS ? (
              <>
                <button
                  type="button"
                  className="display-pager__step"
                  onClick={() => setPage((activePage + pageCount - 1) % pageCount)}
                  aria-label="Previous page"
                >
                  ‹
                </button>
                <span>
                  {activePage + 1} / {pageCount}
                </span>
                <button
                  type="button"
                  className="display-pager__step"
                  onClick={() => setPage((activePage + 1) % pageCount)}
                  aria-label="Next page"
                >
                  ›
                </button>
              </>
            ) : (
              Array.from({ length: pageCount }, (_, index) => (
                <button
                  key={index}
                  type="button"
                  className={`display-pager__dot ${activePage === index ? "is-active" : ""}`}
                  onClick={() => setPage(index)}
                  aria-label={`Show page ${index + 1}`}
                  aria-pressed={activePage === index}
                />
              ))
            )}
          </div>
        ) : null}
        <span>{shortcutsEnabled ? "R refresh · D dashboard" : ""}</span>
      </footer>
    </section>
  );
}
