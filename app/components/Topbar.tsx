import Link from "next/link";
import { memo, useState } from "react";
import {
  buildCopySummary,
  type CopySummaryInput,
} from "../../lib/copy-summary";
import { LOCAL_COLLECTOR } from "../../lib/usage-load";
import { REFRESH_SECONDS } from "../hooks/use-usage-data";
import { ProviderLogo } from "../provider-logo";
import { RefreshCountdown } from "./RefreshCountdown";

/** Title and page-level actions. Copying builds its text on click, not before. */
export const Topbar = memo(function Topbar({
  summary,
  canUpdateMuse,
  shortcuts,
  controlsOpen,
  onToggleControls,
  leagueOpen,
  onLeague,
  refreshing,
  refreshSignal,
  onRefresh,
}: {
  /** Copy-summary input; null until the first usage payload arrives. */
  summary: CopySummaryInput | null;
  canUpdateMuse: boolean;
  shortcuts?: { gemini?: boolean; muse?: boolean };
  controlsOpen: boolean;
  leagueOpen?: boolean;
  onLeague?: () => void;
  onToggleControls: () => void;
  refreshing: boolean;
  refreshSignal: number;
  onRefresh: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
    "idle",
  );

  async function copySummary() {
    if (!summary) return;
    const text = buildCopySummary(summary);
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
      window.setTimeout(() => setCopyState("idle"), 1800);
    } catch {
      setCopyState("error");
      window.setTimeout(() => setCopyState("idle"), 2200);
    }
  }

  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand__signal" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <div>
          <span className="eyebrow">LOCAL-FIRST · MULTI-PROVIDER</span>
          <h1>AI Usage Dashboard</h1>
        </div>
      </div>

      <div className="topbar__actions">
        {onLeague && <button type="button" className="utility-button" onClick={onLeague}
          aria-pressed={leagueOpen}>
          <span aria-hidden="true">{leagueOpen ? "←" : "✦"}</span>
          {leagueOpen ? "Overview" : "League"}
        </button>}
        {shortcuts?.gemini && <a className="utility-button gemini-launch" href="https://gemini.google.com/" target="_blank" rel="noreferrer"
          title="Open Gemini, then choose Settings → Usage limits">
          <ProviderLogo provider={{ id: "gemini", name: "Gemini", shortName: "GE", accent: "#79a9ff" }} />
          Gemini
        </a>}
        {shortcuts?.muse && <a className="utility-button" href="hatch://" title="Open the installed Muse app to check usage">Muse</a>}
        {canUpdateMuse ? (
          <a className="utility-button" href={`${LOCAL_COLLECTOR}/muse`}>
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
          className="utility-button"
          type="button"
          onClick={() => void copySummary()}
          // With nothing on screen there is nothing to copy but a header.
          disabled={!summary?.providers.length}
          title="Copy a sanitized usage summary"
          aria-live="polite"
        >
          <span aria-hidden="true">⌘</span>
          {copyState === "copied"
            ? "Copied"
            : copyState === "error"
              ? "Copy failed"
              : "Summary"}
        </button>
        <button
          className={`utility-button ${controlsOpen ? "is-active" : ""}`}
          type="button"
          onClick={onToggleControls}
          aria-expanded={controlsOpen}
          aria-controls="dashboard-controls"
        >
          <span aria-hidden="true">☷</span>
          Manage
        </button>
        <button
          className="refresh-button"
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          // The visible text is a countdown, which says nothing on its own.
          aria-label={refreshing ? "Refreshing" : "Refresh now"}
        >
          <span aria-hidden="true">{refreshing ? "···" : "↻"}</span>
          {refreshing ? (
            "Refreshing"
          ) : (
            <RefreshCountdown key={refreshSignal} seconds={REFRESH_SECONDS} />
          )}
        </button>
      </div>
    </header>
  );
});
