import { memo } from "react";
import {
  clamp,
  formatAge,
  formatCountdown,
  formatPercent,
  formatProviderBalance,
  formatQuotaReset,
  formatResetDate,
  formatUpdated,
} from "../../lib/format";
import {
  getPeakWindow,
  getPreferredTokenUsage,
  getPrimaryWindow,
  getTokenEstimates,
  isRelayed,
  lookupReset,
  normalizeBars,
  providerHealth,
  providerRisk,
  providerStateLabel,
  sourceOf,
  type ResetLookup,
} from "../../lib/provider-selectors";
import type { HistoryPoint, Provider } from "../../lib/usage-types";
import { ProviderLogo, brandAccent } from "../provider-logo";
import { ProviderTokenPanel } from "./ProviderTokenPanel";
import { WindowRow } from "./WindowRow";

/**
 * One subscription. The hero shows the primary window; below it come every
 * window, the balance, the source's own details and, folded away, the token
 * estimates. A source that is not ready shows what went wrong instead.
 */
export const ProviderCard = memo(function ProviderCard({
  provider,
  history,
  resets,
  warningThreshold,
  remote,
  now,
}: {
  provider: Provider;
  /** The hosted copy: this card was read on some other machine. */
  remote: boolean;
  history: HistoryPoint[];
  resets: ResetLookup;
  warningThreshold: number;
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
}) {
  const primary = getPrimaryWindow(provider);
  // The short window's reset is the one a user waits for, so it gets the hero
  // slot, unless the source listed the window without a reading.
  const fiveHour = provider.windows.find(
    (window) => window.id === "five_hour" && window.usedPercent !== null,
  );
  const resetWindow = fiveHour ?? primary;
  const keyReset = lookupReset(resets, provider.id, resetWindow);
  const bars = normalizeBars(history, provider);
  const isReady = provider.state === "ready";
  const risk = providerRisk(provider, warningThreshold);
  const peakWindow = getPeakWindow(provider);
  // Only a ready source can be stale; a failed one says why it failed.
  const stale = providerHealth(provider, now) === "stale";
  const isManual = provider.sourceKind === "manual";
  const isAntigravity = sourceOf(provider.id) === "antigravity";
  const usageDetails = provider.usageDetails;
  const usedPercent = primary?.usedPercent ?? null;
  const remainingPercent = usedPercent === null ? null : clamp(100 - usedPercent);
  const resetDate = resetWindow?.resetDate;
  const isSingleWindow = provider.windows.length === 1 && usedPercent !== null;
  const tokenEstimates = getTokenEstimates(provider);

  return (
    <article
      className={`provider-card provider-card--${provider.id} provider-card--risk-${risk} ${stale ? "provider-card--stale" : ""}`}
      data-provider={provider.id}
      style={{ "--provider-accent": brandAccent(provider) } as React.CSSProperties}
    >
      <header className="provider-card__header">
        <div className="provider-identity">
          <ProviderLogo provider={provider} />
          <div>
            <h2>{provider.name}</h2>
            <p>{provider.plan || "Plan unknown"}</p>
          </div>
        </div>
        <span
          className={`state-pill state-pill--${provider.state} state-pill--risk-${risk} ${stale ? "state-pill--stale" : ""}`}
        >
          <i />
          {stale
            ? `Stale · ${formatAge(provider.updatedAt, now)}`
            : isReady && risk !== "normal" && peakWindow
              ? `${peakWindow.label} · low quota`
              : providerStateLabel(provider, now)}
        </span>
      </header>

      {usedPercent !== null ? (
        <div className="provider-card__hero">
          <div className="usage-ring" aria-hidden="true" style={{
            "--ring-value": `${(remainingPercent ?? 0) * 3.6}deg`,
          } as React.CSSProperties} />
          <div className="quota-facts">
            <span className="quota-facts__window">{primary?.label}</span>
            <dl className="quota-facts__figures">
              <div><dt>Remaining</dt><dd>{formatPercent(remainingPercent)}</dd></div>
            </dl>
          </div>
          <div className="quota-reset">
            <span>{fiveHour && fiveHour !== primary ? "5-hour reset" : "Resets"}</span>
            <div>
              {resetDate ? (
                <time dateTime={resetDate}>{formatResetDate(resetDate)}</time>
              ) : keyReset.resetsAt ? (
                <>
                  <time dateTime={keyReset.resetsAt}>{keyReset.estimated ? "≈ " : ""}{formatQuotaReset(keyReset.resetsAt)}</time>
                  <small>{formatCountdown(keyReset.resetsAt, now)}</small>
                </>
              ) : <strong>{isAntigravity ? "No active reset" : "Not reported"}</strong>}
            </div>
          </div>
        </div>
      ) : null}

      {isReady ? (
        <>
          {provider.windows.length ? (
            <div className="window-list">
              {provider.windows.map((window) => (
                <WindowRow
                  key={window.id}
                  window={window}
                  reset={lookupReset(resets, provider.id, window)}
                  compact={isSingleWindow}
                  showReset={!isSingleWindow && (!isAntigravity || Boolean(window.resetsAt))}
                />
              ))}
            </div>
          ) : (
            <div className="metric-only-state">
              <span aria-hidden="true">↗</span>
              <p>
                This source reports balance or per-model stats; it has no
                subscription quota window to convert.
              </p>
            </div>
          )}
          {provider.message ? (
            <div className="provider-notice">
              <span aria-hidden="true">i</span>
              <p>{provider.message}</p>
            </div>
          ) : null}
        </>
      ) : (
        <div className="provider-action">
          <span aria-hidden="true">!</span>
          <div>
            <strong>{providerStateLabel(provider, now)}</strong>
            <p>{provider.message}</p>
          </div>
        </div>
      )}

      {/* Not when a limit above already states the same figure as its use
          (Copilot's credits this month): once is enough. */}
      {provider.balance &&
      !provider.windows.some(
        (window) => window.used === provider.balance?.value,
      ) ? (
        <div className="balance-chip">
          <span>{provider.balance.label}</span>
          <b>{formatProviderBalance(provider.balance)}</b>
        </div>
      ) : null}

      {usageDetails?.length ? (
        <dl className="provider-metrics">
          {usageDetails.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {provider.readings?.length ? (
        <details className="provider-disclosure provider-readings">
          <summary>Source readings</summary>
          {provider.readings.map((reading) => (
            <section key={reading.id}>
              <h3>{reading.name}</h3>
              <p>{reading.scope}{reading.updatedAt ? ` · ${formatAge(reading.updatedAt, now)}` : ""}</p>
              <dl className="provider-metrics">
                {reading.windows.map((window) => (
                  <div key={window.id}>
                    <dt>{window.label}</dt>
                    <dd title={window.usedPercent === null ? undefined : `${window.usedPercent}%`}>
                      {formatPercent(window.usedPercent)}{window.usedPercent === null ? "" : " used"}
                    </dd>
                  </div>
                ))}
                {reading.windows.filter((window) => window.resetsAt).map((window) => (
                  <div key={`${window.id}-reset`}>
                    <dt>Resets</dt>
                    <dd>{formatUpdated(window.resetsAt)}</dd>
                  </div>
                ))}
                {reading.details.map(({ label, value }) => (
                  <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
              {reading.message ? <p>{reading.message}</p> : null}
            </section>
          ))}
        </details>
      ) : null}

      {tokenEstimates.length ? (
        <details className="provider-disclosure">
          <summary>Token usage details</summary>
          <ProviderTokenPanel
            estimates={tokenEstimates}
            preferred={getPreferredTokenUsage(provider)}
            relayed={remote || isRelayed(provider)}
          />
        </details>
      ) : null}

      <footer className="provider-card__footer">
        {isManual ? null : <div>
          <span className="eyebrow">Past 24 hours</span>
          {bars.length > 1 ? (
            <div
              className="micro-bars"
              aria-label="Observed usage trend over the past 24 hours"
            >
              {bars.map((value, index) => (
                <i
                  key={`${index}-${value}`}
                  style={{ height: `${Math.max(8, value)}%` }}
                />
              ))}
            </div>
          ) : (
            <p className="history-pending">Collecting history</p>
          )}
        </div>}
        <div className="source-meta">
          <span>{provider.source}</span>
          <small title={formatUpdated(provider.updatedAt)}>
            {isManual
              ? provider.updatedAt ? `Updated ${formatUpdated(provider.updatedAt)}` : "No snapshot saved"
              : formatAge(provider.updatedAt, now)}
          </small>
        </div>
      </footer>
    </article>
  );
});
