import { memo } from "react";
import type { ResetLookup, TrendBars } from "../../lib/provider-selectors";
import type { Provider } from "../../lib/usage-types";
import { LoadingCard } from "./LoadingCard";
import { ProviderCard } from "./ProviderCard";

/**
 * The subscription cards. An empty grid has three causes of its own, and each
 * gets its message: everything hidden, still loading, or a collector with no
 * source switched on. A failed load is the alert's to explain, above.
 */
export const ProviderGrid = memo(function ProviderGrid({
  providers,
  hasProviders,
  loading,
  remote,
  trends,
  resets,
  warningThreshold,
  showPace,
  now,
  onOpenControls,
  onHideProvider,
}: {
  /** Providers currently visible on the dashboard. */
  providers: Provider[];
  /** Whether the payload reported any providers at all, visible or hidden. */
  hasProviders: boolean;
  /** No finished round of readings has arrived yet. */
  loading: boolean;
  /** The hosted copy: nothing can be set up from this page's computer. */
  remote: boolean;
  trends: ReadonlyMap<Provider["id"], TrendBars>;
  resets: ResetLookup;
  warningThreshold: number;
  showPace: boolean;
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
  onOpenControls: () => void;
  onHideProvider?: (providerId: Provider["id"]) => void;
}) {
  return (
    <section className="provider-grid" aria-label="AI provider usage">
      {providers.length ? (
        // Keep the saved order within each group. Token-only sources
        // should not push a usable quota below the first mobile screen.
        [...providers].sort((a, b) => Number(!!b.windows.length) - Number(!!a.windows.length)).map((provider) => (
          <ProviderCard
            showPace={showPace}
            key={provider.id}
            provider={provider}
            remote={remote}
            trend={trends.get(provider.id)}
            resets={resets}
            warningThreshold={warningThreshold}
            now={now}
            onHideProvider={onHideProvider}
          />
        ))
      ) : hasProviders ? (
        <div className="provider-empty-state">
          <span aria-hidden="true">◌</span>
          <strong>All providers are hidden</strong>
          <p>Re-enable at least one provider under Manage.</p>
          <button type="button" onClick={onOpenControls}>
            Open Manage
          </button>
        </div>
      ) : loading ? (
        <>
          <LoadingCard />
          <LoadingCard />
          <LoadingCard />
        </>
      ) : (
        <div className="provider-empty-state">
          <span aria-hidden="true">◌</span>
          <strong>No sources connected</strong>
          <p>
            {remote
              ? "The collector that pushes to this dashboard has no source switched on."
              : "Use your CLI once, then refresh. For an API key, run npx burnrings configure or open Sources in the Mac app."}
          </p>
          {!remote && (
            <a href="https://github.com/0xBigotry7/burnrings#supported-sources" target="_blank" rel="noopener noreferrer">
              Set up a source ↗
            </a>
          )}
        </div>
      )}
    </section>
  );
});
