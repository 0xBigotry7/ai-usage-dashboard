import { memo } from "react";
import type { ResetLookup } from "../../lib/provider-selectors";
import type { HistoryPoint, Provider } from "../../lib/usage-types";
import { LoadingCard } from "./LoadingCard";
import { ProviderCard } from "./ProviderCard";

/**
 * The subscription cards. An empty grid has four causes, and each gets its own
 * message: everything hidden, nothing reachable, still loading, or a collector
 * with no source switched on.
 */
export const ProviderGrid = memo(function ProviderGrid({
  providers,
  hasProviders,
  loading,
  failed,
  remote,
  history,
  resets,
  warningThreshold,
  now,
  onOpenControls,
  onRetry,
}: {
  /** Providers currently visible on the dashboard. */
  providers: Provider[];
  /** Whether the payload reported any providers at all, visible or hidden. */
  hasProviders: boolean;
  /** No finished round of readings has arrived yet. */
  loading: boolean;
  failed: boolean;
  /** The hosted copy: nothing can be set up from this page's computer. */
  remote: boolean;
  history: HistoryPoint[];
  resets: ResetLookup;
  warningThreshold: number;
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
  onOpenControls: () => void;
  onRetry: () => void;
}) {
  return (
    <section className="provider-grid" aria-label="AI provider usage">
      {providers.length ? (
        providers.map((provider) => (
          <ProviderCard
            key={provider.id}
            provider={provider}
            remote={remote}
            history={history}
            resets={resets}
            warningThreshold={warningThreshold}
            now={now}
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
      ) : failed ? (
        <div className="provider-empty-state provider-empty-state--error">
          <span aria-hidden="true">!</span>
          <strong>Cannot read provider usage right now</strong>
          <p>The page keeps trying, or you can refresh manually.</p>
          <button type="button" onClick={onRetry}>
            Retry now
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
              : "The collector is running, but no source is switched on. Add one with npx ai-usage-hub configure, or on the Sources page of the macOS app."}
          </p>
        </div>
      )}
    </section>
  );
});
