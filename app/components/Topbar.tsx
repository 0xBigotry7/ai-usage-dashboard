import Link from "next/link";
import { memo, useEffect, useRef, useState, type RefObject } from "react";
import {
  buildCopySummary,
  type CopySummaryInput,
} from "../../lib/copy-summary";
import { getLocalCollectorUrl } from "../../lib/usage-load";
import { ProviderLogo } from "../provider-logo";
import { BurnRingsMark } from "./BurnRingsMark";
import { RefreshCountdown } from "./RefreshCountdown";

/** Title and page-level actions. Copying builds its text on click, not before. */
export const Topbar = memo(function Topbar({
  summary,
  canUpdateMuse,
  shortcuts,
  controlsOpen,
  manageButtonRef,
  onToggleControls,
  leagueOpen,
  onLeague,
  refreshing,
  nextPollAt,
  onRefresh,
}: {
  /** Copy-summary input; null until the first usage payload arrives. */
  summary: CopySummaryInput | null;
  canUpdateMuse: boolean;
  shortcuts?: { gemini?: boolean; muse?: boolean };
  controlsOpen: boolean;
  /** Where the focus goes back to when the Manage panel closes. */
  manageButtonRef: RefObject<HTMLButtonElement | null>;
  leagueOpen?: boolean;
  onLeague?: () => void;
  onToggleControls: () => void;
  refreshing: boolean;
  /** When the next automatic load is due; null before the first one. */
  nextPollAt: number | null;
  onRefresh: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
    "idle",
  );
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  async function copySummary() {
    if (!summary) return;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const text = buildCopySummary(summary);
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopyState("idle");
      }, 1800);
    } catch {
      setCopyState("error");
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopyState("idle");
      }, 2200);
    }
  }

  const copyResult =
    copyState === "copied"
      ? "Copied"
      : copyState === "error"
        ? "Copy failed"
        : "";

  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand__signal" aria-hidden="true">
          <BurnRingsMark />
        </span>
        <div>
          <span className="eyebrow">LOCAL-FIRST · MULTI-PROVIDER</span>
          <h1>BurnRings</h1>
        </div>
      </div>

      <div className="topbar__actions">
        {onLeague && <button type="button" className="utility-button" onClick={onLeague}>
          {/* Drawn, not typed: Safari's font has this star no bigger than a dot. */}
          <span aria-hidden="true">
            {leagueOpen ? "←" : (
              <svg viewBox="0 0 12 12" width="11" height="11" fill="currentColor">
                <path d="M6 0c.5 3.6 2.4 5.5 6 6-3.6.5-5.5 2.4-6 6-.5-3.6-2.4-5.5-6-6 3.6-.5 5.5-2.4 6-6Z" />
              </svg>
            )}
          </span>
          {leagueOpen ? "Overview" : "BurnBoard"}
        </button>}
        {shortcuts?.gemini && <a className="utility-button gemini-launch" href="https://gemini.google.com/" target="_blank" rel="noreferrer"
          title="Open Gemini, then choose Settings → Usage limits">
          <ProviderLogo provider={{ id: "gemini", name: "Gemini", shortName: "GE", accent: "#79a9ff" }} />
          Gemini
        </a>}
        {shortcuts?.muse && <a className="utility-button" href="hatch://" title="Open the installed Muse app to check usage">Muse</a>}
        {canUpdateMuse ? (
          <a className="utility-button" href={`${getLocalCollectorUrl()}/muse`}>
            Update Muse
          </a>
        ) : null}
        <Link
          className="utility-button display-launch"
          href="/display"
          title="Open the standalone view for an external always-on screen"
        >
          <span aria-hidden="true">▣</span>
          Display
        </Link>
        <button
          className="utility-button utility-button--summary"
          type="button"
          onClick={() => void copySummary()}
          // With nothing on screen there is nothing to copy but a header.
          disabled={!summary?.providers.length}
          title="Copy a sanitized usage summary"
        >
          {/* The mark changes too: on a phone it is all there is to see. */}
          <span aria-hidden="true">
            {copyState === "copied" ? "✓" : copyState === "error" ? "!" : "⌘"}
          </span>
          {copyState === "idle" ? "Summary" : copyResult}
        </button>
        <span className="visually-hidden" role="status">
          {copyResult}
        </span>
        <button
          className={`utility-button ${controlsOpen ? "is-active" : ""}`}
          type="button"
          onClick={onToggleControls}
          ref={manageButtonRef}
          title="Choose sources, the warning level and shortcuts"
          aria-expanded={controlsOpen}
          // The panel exists only while it is open.
          aria-controls={controlsOpen ? "dashboard-controls" : undefined}
        >
          <span aria-hidden="true">☷</span>
          Manage
        </button>
        <button
          className="refresh-button"
          type="button"
          onClick={onRefresh}
          // Not `disabled`: that would drop the keyboard focus on the page.
          aria-disabled={refreshing}
          // The visible text is a countdown, which says nothing on its own.
          aria-label={refreshing ? "Refreshing" : "Refresh now"}
        >
          <span aria-hidden="true">{refreshing ? "···" : "↻"}</span>
          {refreshing ? (
            "Refreshing"
          ) : (
            <RefreshCountdown key={nextPollAt} deadline={nextPollAt} />
          )}
        </button>
      </div>
    </header>
  );
});
