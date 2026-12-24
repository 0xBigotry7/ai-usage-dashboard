"use client";

import { useCallback, useState, useEffect } from "react";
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
import { useDashboardModel } from "./hooks/use-dashboard-model";
import { useDashboardShortcuts } from "./hooks/use-dashboard-shortcuts";
import { usePreferences } from "./hooks/use-preferences";
import { LOCAL_COLLECTOR, stopLeagueDownloads } from "../lib/usage-load";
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
    refreshSignal,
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

  const {
    visibleProviders,
    planProviders,
    prepaidProviders,
    resolvedResets,
    riskCount,
    summary,
  } = useDashboardModel({ data, history, hiddenProviders, warningThreshold });

  const refresh = useCallback(() => void load(true), [load]);
  const toggleControls = useCallback(
    () => setControlsOpen((value) => !value),
    [],
  );
  const openControls = useCallback(() => setControlsOpen(true), []);
  const toggleLeague = useCallback((enabled: boolean) => {
    setLeagueEnabled(enabled);
    setLeagueOpen(false);
    try { localStorage.setItem("dashboard.league", enabled ? "on" : "off"); }
    catch { /* Session only. */ }
    setLeagueDownloadsLeftOn(false);
    if (enabled) return;
    // The League's first view starts a daily download of public standings in
    // the collector. With the League put away, nothing on this page could
    // stop it again, so putting it away stops it.
    void stopLeagueDownloads().then((stopped) =>
      setLeagueDownloadsLeftOn(!stopped),
    );
  }, []);
  // The League is served by the collector on this computer; a hosted copy
  // has nothing to frame.
  const leagueAvailable = leagueEnabled && !hosted;

  useDashboardShortcuts({
    enabled: shortcutsEnabled,
    displayMode,
    onRefresh: refresh,
    onToggleControls: toggleControls,
  });

  return (
    <main className={displayMode ? "dashboard dashboard--display" : "dashboard"}>
      <a className="skip-link" href="#dashboard-content">
        Skip to main content
      </a>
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
              hasProviders={Boolean(data?.providers.length)}
              resets={resolvedResets}
              failure={failure}
              hosted={hosted}
              shortcutsEnabled={shortcutsEnabled}
              now={now}
              refreshSignal={refreshSignal}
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
                onToggleControls={toggleControls}
                refreshing={refreshing}
                refreshSignal={refreshSignal}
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
                  onToggleShortcuts={toggleShortcuts}
                  leagueEnabled={hosted ? undefined : leagueEnabled}
                  // The answer to "off" can arrive after the League is on again.
                  leagueDownloadsLeftOn={leagueDownloadsLeftOn && !leagueEnabled}
                  onToggleLeague={toggleLeague}
                  onSignOut={hosted ? signOut : undefined}
                />
              ) : null}

              {leagueAvailable && leagueOpen ? (
                // The frame lives on the collector. When that is not there, a
                // browser draws its own broken-page icon; say what is wrong.
                failure ? (
                  <ConnectionAlert failure={failure} hosted={hosted} onRetry={refresh} />
                ) : (
                  <iframe
                    className="league-frame"
                    title="AI Usage League"
                    referrerPolicy="no-referrer"
                    // Share and Copy inside the League need these two.
                    allow="clipboard-write; web-share"
                    // The League keeps its settings and circle keys by address,
                    // so it stays on the name this page was opened with.
                    src={`http://${window.location.hostname === "localhost" ? "localhost" : "127.0.0.1"}:4317/league/#dashboard`}
                  />
                )
              ) : <>
              <OverviewStrip
                data={data}
                providers={visibleProviders}
                resets={resolvedResets}
                riskCount={riskCount}
                now={now}
                failure={failure}
                hosted={hosted}
              />

              <TokenOverview
                providers={visibleProviders}
                loading={!data}
                remote={hosted}
                now={now}
              />

              <ConnectionAlert failure={failure} hosted={hosted} onRetry={refresh} />

              {/* With only prepaid sources on screen the grid has nothing to
                  show, and its empty state would claim they are hidden. */}
              {planProviders.length || !prepaidProviders.length ? (
                <ProviderGrid
                  providers={planProviders}
                  hasProviders={Boolean(data?.providers.length)}
                  loading={!data?.generatedAt}
                  failed={Boolean(failure)}
                  remote={hosted}
                  history={history}
                  resets={resolvedResets}
                  warningThreshold={warningThreshold}
                  now={now}
                  onOpenControls={openControls}
                  onRetry={refresh}
                />
              ) : null}

              {historyTruncated ? (
                <p className="history-truncated" role="note">
                  History truncated; showing only the most recent data
                </p>
              ) : null}

              <BalanceStrip providers={prepaidProviders} now={now} />

              </>}
              <DashboardFooter version={data?.collector.version} hosted={hosted} />
            </>
          )}
        </div>
      </div>
    </main>
  );
}
