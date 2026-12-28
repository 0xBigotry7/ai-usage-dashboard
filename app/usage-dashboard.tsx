"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AccessGate } from "./components/AccessGate";
import { BalanceStrip } from "./components/BalanceStrip";
import { ConnectionAlert } from "./components/ConnectionAlert";
import { ControlDock } from "./components/ControlDock";
import { DashboardFooter } from "./components/DashboardFooter";
import { DedicatedDisplay } from "./components/DedicatedDisplay";
import { OverviewStrip } from "./components/OverviewStrip";
import { ProviderGrid } from "./components/ProviderGrid";
import { TokenOverview } from "./components/TokenOverview";
import { Topbar } from "./components/Topbar";
import { ValueTelemetryBar } from "./components/ValueTelemetryBar";
import { useDashboardModel } from "./hooks/use-dashboard-model";
import { useDashboardShortcuts } from "./hooks/use-dashboard-shortcuts";
import { usePreferences } from "./hooks/use-preferences";
import { getLocalCollectorUrl, stopLeagueDownloads } from "../lib/usage-load";
import { useUsageData } from "./hooks/use-usage-data";

/**
 * The whole web dashboard. It owns the data and the preferences and picks the
 * view; the components below only draw. `/` and `/display` both render it, so
 * the two views never disagree.
 */
export function UsageDashboard({
  displayMode = false,
}: {
  displayMode?: boolean;
} = {}) {
  const {
    warningThreshold,
    hiddenProviders,
    shortcutsEnabled,
    showPace,
    togglePace,
    chooseWarningThreshold,
    toggleProvider,
    toggleShortcuts,
  } = usePreferences();
  const {
    data,
    history,
    historyTruncated,
    failure,
    hosted,
    refreshing,
    nextPollAt,
    now,
    locked,
    load,
    signOut,
  } = useUsageData();
  const [leagueEnabled, setLeagueEnabled] = useState(false);
  const [leagueOpen, setLeagueOpen] = useState(false);
  const [leagueDownloadsLeftOn, setLeagueDownloadsLeftOn] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try { setLeagueEnabled(localStorage.getItem("dashboard.league") === "on"); }
      catch { /* Storage unavailable. Keep this session local. */ }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const [controlsOpen, setControlsOpen] = useState(false);
  const manageButtonRef = useRef<HTMLButtonElement>(null);
  const leagueToggleSeqRef = useRef(0);

  const {
    visibleProviders,
    planProviders,
    prepaidProviders,
    resolvedResets,
    trends,
    riskCount,
    summary,
  } = useDashboardModel({
    data,
    history,
    hiddenProviders,
    warningThreshold,
    now,
  });

  // One at a time: a second request would cut the first short.
  const refresh = useCallback(() => {
    if (!refreshing) void load(true);
  }, [load, refreshing]);
  const toggleControls = useCallback(
    () => setControlsOpen((value) => !value),
    [],
  );
  const openControls = useCallback(() => setControlsOpen(true), []);
  const closeControls = useCallback(() => {
    setControlsOpen(false);
    manageButtonRef.current?.focus();
  }, []);
  const toggleLeague = useCallback((enabled: boolean) => {
    const sequence = ++leagueToggleSeqRef.current;
    setLeagueEnabled(enabled);
    setLeagueOpen(false);
    try { localStorage.setItem("dashboard.league", enabled ? "on" : "off"); }
    catch { /* Session only. */ }
    setLeagueDownloadsLeftOn(false);
    if (enabled) return;
    // The collector downloads public standings once a day after a yes in the
    // League. With the League put away, nothing on this page could
    // stop it again, so putting it away stops it.
    void stopLeagueDownloads().then((stopped) => {
      if (leagueToggleSeqRef.current === sequence) {
        setLeagueDownloadsLeftOn(!stopped);
      }
    });
  }, []);
  const handleSignOut = useCallback(() => {
    setControlsOpen(false);
    setLeagueOpen(false);
    void signOut();
  }, [signOut]);
  // The League is served by the collector on this computer; a hosted copy
  // has nothing to frame.
  const leagueAvailable = leagueEnabled && !hosted;

  useDashboardShortcuts({
    // Behind the gate there is nothing to refresh or manage.
    enabled: shortcutsEnabled && !locked,
    displayMode,
    onRefresh: refresh,
    onToggleControls: toggleControls,
    onOpenControls: openControls,
  });

  return (
    <main className={displayMode ? "dashboard dashboard--display" : "dashboard"}>
      {/* Past the top bar, to the first thing that is content. Behind the
          gate there is nowhere to skip to. */}
      {locked ? null : (
        <a className="skip-link" href="#main-content">
          Skip to main content
        </a>
      )}
      <div className="ambient ambient--one" />
      <div className="ambient ambient--two" />

      <div className="dashboard__shell">
        {locked ? <AccessGate onUnlocked={load} /> : null}

        <div
          className={
            locked
              ? "dashboard__content dashboard__content--locked"
              : "dashboard__content"
          }
          id="dashboard-content"
          inert={locked ? true : undefined}
        >
          {displayMode ? (
            <DedicatedDisplay
              data={data}
              providers={visibleProviders}
              allProviders={data?.providers}
              hasProviders={Boolean(data?.providers.length)}
              resets={resolvedResets}
              failure={failure}
              hosted={hosted}
              shortcutsEnabled={shortcutsEnabled}
              now={now}
              nextPollAt={nextPollAt}
              refreshing={refreshing}
              warningThreshold={warningThreshold}
              onRefresh={refresh}
            />
          ) : (
            <>
              <Topbar
                leagueOpen={leagueOpen}
                onLeague={leagueAvailable ? () => { setLeagueOpen(!leagueOpen); setControlsOpen(false); } : undefined}
                summary={summary}
                shortcuts={data?.desktopShortcuts}
                canUpdateMuse={!hosted && (data?.providers.some((provider) => provider.id === "muse" && provider.sourceKind === "manual") ?? false)}
                controlsOpen={controlsOpen}
                manageButtonRef={manageButtonRef}
                onToggleControls={toggleControls}
                refreshing={refreshing}
                nextPollAt={nextPollAt}
                onRefresh={refresh}
              />

              {controlsOpen ? (
                <ControlDock
                  providers={data?.providers || []}
                  hiddenProviders={hiddenProviders}
                  warningThreshold={warningThreshold}
                  riskCount={riskCount}
                  onToggleProvider={toggleProvider}
                  onChooseWarningThreshold={chooseWarningThreshold}
                  shortcutsEnabled={shortcutsEnabled}
                  showPace={showPace}
                  onTogglePace={togglePace}
                  onToggleShortcuts={toggleShortcuts}
                  leagueEnabled={hosted ? undefined : leagueEnabled}
                  // The answer to "off" can arrive after the League is on again.
                  leagueDownloadsLeftOn={leagueDownloadsLeftOn && !leagueEnabled}
                  onToggleLeague={toggleLeague}
                  onSignOut={hosted ? handleSignOut : undefined}
                  onClose={closeControls}
                />
              ) : null}

              {leagueAvailable && leagueOpen ? (
                // The frame lives on the collector. When that is not there, a
                // browser draws its own broken-page icon; say what is wrong.
                failure && failure.kind !== "stopped" ? (
                  <div id="main-content" tabIndex={-1}>
                    <ConnectionAlert failure={failure} hosted={hosted} retrying={refreshing} onRetry={refresh} />
                  </div>
                ) : (
                  <iframe
                    className="league-frame"
                    id="main-content"
                    title="BurnBoard"
                    referrerPolicy="no-referrer"
                    // Share and Copy inside the League need these two.
                    allow="clipboard-write; web-share"
                    // The League keeps its settings and circle keys by address,
                    // so it stays on the name this page was opened with.
                    src={`${getLocalCollectorUrl(window.location.hostname)}/league/#dashboard`}
                  />
                )
              ) : <>
              <OverviewStrip
                data={data}
                providers={visibleProviders}
                hiddenCount={
                  (data?.providers.length ?? 0) - visibleProviders.length
                }
                resets={resolvedResets}
                riskCount={riskCount}
                now={now}
                failure={failure}
                hosted={hosted}
              />

              <ConnectionAlert failure={failure} hosted={hosted} retrying={refreshing} onRetry={refresh} />

              {/* With only prepaid sources on screen the grid has nothing to
                  show, and its empty state would claim they are hidden. With
                  a failed load and no cards, the alert has said it all. */}
              {planProviders.length ||
              (!prepaidProviders.length && !(failure && !data?.providers.length)) ? (
                <ProviderGrid
                  providers={planProviders}
                  showPace={showPace}
                  hasProviders={Boolean(data?.providers.length)}
                  loading={!data?.generatedAt}
                  remote={hosted}
                  trends={trends}
                  resets={resolvedResets}
                  warningThreshold={warningThreshold}
                  now={now}
                  onOpenControls={openControls}
                  onHideProvider={toggleProvider}
                />
              ) : null}

              {historyTruncated ? (
                <p className="history-truncated" role="note">
                  History truncated; showing only the most recent data
                </p>
              ) : null}

              <BalanceStrip providers={prepaidProviders} now={now} />

              {visibleProviders.length > 0 && (
                <>
                  <TokenOverview
                    providers={visibleProviders}
                    loading={!data && !failure}
                    remote={hosted}
                    now={now}
                  />

                  <ValueTelemetryBar
                    hosted={hosted}
                    refreshKey={data?.generatedAt ?? null}
                  />
                </>
              )}

              </>}
              <DashboardFooter
                version={data?.collector.version}
                hosted={hosted}
                shortcutsEnabled={shortcutsEnabled && !locked}
              />
            </>
          )}
        </div>
      </div>
    </main>
  );
}
