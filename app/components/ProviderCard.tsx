import { quotaBurnForecast, quotaPace } from "../../lib/quota-pace";
import { memo, useEffect, useRef, useState } from "react";
import {
  clamp,
  formatAge,
  formatCountdown,
  formatPaceRate,
  formatPercent,
  formatProviderBalance,
  formatQuotaReset,
  formatResetDate,
  formatShortDuration,
  formatTokens,
  formatUpdated,
} from "../../lib/format";
import {
  getConfigureCommand,
  getPeakWindow,
  getPreferredTokenUsage,
  getPrimaryWindow,
  getTokenEstimates,
  isAwaited,
  isRelayed,
  describeTrend,
  lookupReset,
  needsAttention,
  providerHealth,
  providerRisk,
  providerStateLabel,
  riskLabel,
  sourceOf,
  staleLabel,
  tokenPeriodLabel,
  type ResetLookup,
  type TrendBars,
} from "../../lib/provider-selectors";
import type { Provider } from "../../lib/usage-types";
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
  trend,
  resets,
  warningThreshold,
  showPace,
  remote,
  now,
  onHideProvider,
}: {
  provider: Provider;
  /** The hosted copy: this card was read on some other machine. */
  remote: boolean;
  /** The headline limit over the past 24 hours, once there is a reading. */
  trend: TrendBars | undefined;
  resets: ResetLookup;
  warningThreshold: number;
  showPace: boolean;
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
  onHideProvider?: (providerId: Provider["id"]) => void;
}) {
  const primary = getPrimaryWindow(provider);
  // The headline ring and its countdown always describe the same limit.
  const keyReset = lookupReset(resets, provider.id, primary);
  const isReady = provider.state === "ready";
  const risk = providerRisk(provider, warningThreshold, now);
  const peakWindow = getPeakWindow(provider, now);
  // Only a ready source can be stale; a failed one says why it failed.
  const stale = providerHealth(provider, now) === "stale";
  // Old although somebody asks. Any other old card is only dimmed: there is
  // nothing to repair.
  const overdue = stale && needsAttention(provider, now);
  const isManual = provider.sourceKind === "manual";
  const logsOnly = provider.sourceKind === "session_logs" && !provider.windows.length;
  const device = isRelayed(provider) && provider.sourceName ? provider.accountAlias : null;
  const title = device ? provider.sourceName : provider.name;
  const isWaiting = isAwaited(provider);
  const planLabel = device || provider.plan || (isWaiting ? "This computer" : logsOnly ? "Local session logs" : "Plan unknown");
  const isAntigravity = sourceOf(provider.id) === "antigravity";
  const usageDetails = provider.usageDetails;
  const usedPercent = primary?.usedPercent ?? null;
  const remainingPercent = usedPercent === null ? null : clamp(100 - usedPercent);
  const resetDate = primary?.resetDate;
  const pace = primary && showPace && isReady && !stale ? quotaPace(primary, now) : null;
  const forecast = pace && primary ? quotaBurnForecast(primary, now) : null;
  const isSingleWindow = provider.windows.length === 1 && usedPercent !== null;
  const tokenEstimates = getTokenEstimates(provider);
  const isNeedsConfig = provider.state === "needs_configuration";
  const configureCommand =
    isNeedsConfig && !isWaiting && !remote ? getConfigureCommand(provider.id) : null;
  const [cmdCopyState, setCmdCopyState] = useState<"idle" | "copied" | "error">(
    "idle",
  );
  const cmdCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (cmdCopyTimerRef.current !== null) {
        window.clearTimeout(cmdCopyTimerRef.current);
      }
    };
  }, []);

  async function copyConfigureCommand() {
    if (!configureCommand) return;
    if (cmdCopyTimerRef.current !== null) {
      window.clearTimeout(cmdCopyTimerRef.current);
      cmdCopyTimerRef.current = null;
    }
    try {
      await navigator.clipboard.writeText(configureCommand);
      setCmdCopyState("copied");
      cmdCopyTimerRef.current = window.setTimeout(() => {
        cmdCopyTimerRef.current = null;
        setCmdCopyState("idle");
      }, 1800);
    } catch {
      setCmdCopyState("error");
      cmdCopyTimerRef.current = window.setTimeout(() => {
        cmdCopyTimerRef.current = null;
        setCmdCopyState("idle");
      }, 2200);
    }
  }

  const pillLabel = stale
    ? staleLabel(provider, now)
    : isReady && risk !== "normal" && peakWindow
      ? `${peakWindow.label} · ${riskLabel(peakWindow)}`
      : providerStateLabel(provider, now);
  // A source that only counts tokens: the count is the one figure it has, so
  // it is not left folded away under the details.
  const onlyFigure =
    isReady && !provider.windows.length && !provider.balance
      ? getPreferredTokenUsage(provider)
      : null;

  return (
    <article
      className={`provider-card provider-card--${provider.id} provider-card--risk-${risk} ${stale ? "provider-card--stale" : ""} ${overdue ? "provider-card--overdue" : ""}`}
      aria-label={provider.name}
      data-provider={provider.id}
      style={{ "--provider-accent": brandAccent(provider) } as React.CSSProperties}
    >
      <header className="provider-card__header">
        <div className="provider-identity">
          <ProviderLogo provider={provider} />
          <div>
            <h2 title={provider.name}>{title}</h2>
            <p className={device ? "device-alias" : undefined} title={planLabel}>{planLabel}</p>
          </div>
        </div>
        <span
          className={`state-pill state-pill--${isWaiting || (stale && !overdue) ? "waiting" : provider.state} state-pill--risk-${risk} ${overdue ? "state-pill--stale" : ""}`}
          title={pillLabel}
        >
          <i />
          <span className="state-pill__label">{pillLabel}</span>
        </span>
      </header>

      {usedPercent !== null ? (
        <div className="provider-card__hero">
          <div className="usage-ring" aria-hidden="true" style={{
            "--ring-value": `${(remainingPercent ?? 0) * 3.6}deg`,
          } as React.CSSProperties}>
            {pace && <i className="pace-marker" style={{ transform: "rotate(" + pace.share + "turn)" }} />}
          </div>
          <div className="quota-facts">
            <span className="quota-facts__window">{primary?.label}</span>
            <dl className="quota-facts__figures">
              <div><dt>Remaining</dt><dd>{formatPercent(remainingPercent)}</dd></div>
            </dl>
            {pace && (
              <span className="pace-reading" title="White dot · time remaining in this quota cycle">
                {pace.approximate ? "≈" : ""}{pace.target}% time left
                <span> · {pace.delta === 0 ? "On pace" : Math.abs(pace.delta) + " pts " + (pace.delta > 0 ? "over pace" : "under pace")}</span>
              </span>
            )}
            {forecast && (
              <span className="pace-forecast">
                At this pace: ~{formatShortDuration(forecast.exhaustsInMs)} left · keep under{" "}
                {forecast.safeBudgetPerDay !== null
                  ? `${formatPaceRate(forecast.safeBudgetPerDay)}/day`
                  : `${formatPaceRate(forecast.safeBudgetPerHour ?? 0)}/hr`}
              </span>
            )}
          </div>
          <div className="quota-reset">
            <span>Resets</span>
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
      ) : isWaiting ? (
        // The ring's place is kept, so the card does not jump when it arrives.
        <div className="provider-card__hero" role="status">
          <div className="usage-ring" aria-hidden="true" style={{ "--ring-value": "0deg" } as React.CSSProperties} />
          <div className="quota-facts">
            <span className="quota-facts__window">{provider.message}</span>
            <dl className="quota-facts__figures">
              <div><dt>Remaining</dt><dd>—</dd></div>
            </dl>
          </div>
        </div>
      ) : null}

      {isWaiting ? null : isReady ? (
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
                  now={now}
                />
              ))}
            </div>
          ) : (
            <div className="metric-only-state">
              <span aria-hidden="true">↗</span>
              <p>
                {logsOnly
                  ? "Session logs show tokens used. They don’t report your remaining quota."
                  : "This source reports a balance or model statistics without a quota window."}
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
            {isNeedsConfig && (configureCommand || onHideProvider) ? (
              <div className="provider-action__controls">
                {configureCommand ? (
                  <button
                    type="button"
                    className={`provider-action__cmd ${cmdCopyState === "copied" ? "is-copied" : ""}`}
                    onClick={() => void copyConfigureCommand()}
                    title={`Copy "${configureCommand}"`}
                  >
                    <code>{configureCommand}</code>
                    <span aria-hidden="true">
                      {cmdCopyState === "copied"
                        ? "✓ Copied"
                        : cmdCopyState === "error"
                          ? "! Failed"
                          : "Copy"}
                    </span>
                  </button>
                ) : null}
                {onHideProvider ? (
                  <button
                    type="button"
                    className="provider-action__hide"
                    onClick={() => onHideProvider(provider.id)}
                    title={`Hide ${provider.name} (re-enable anytime under Manage)`}
                  >
                    Hide
                  </button>
                ) : null}
                <span className="visually-hidden" role="status">
                  {cmdCopyState === "copied"
                    ? "Copied setup command"
                    : cmdCopyState === "error"
                      ? "Copy failed"
                      : ""}
                </span>
              </div>
            ) : null}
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

      {onlyFigure ? (
        <div className="balance-chip">
          <span>{tokenPeriodLabel(onlyFigure)} · tokens</span>
          <b>
            {onlyFigure.estimated ? "≈" : ""}
            {formatTokens(onlyFigure.totalTokens)}
          </b>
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
            relayed={remote || isRelayed(provider)}
          />
        </details>
      ) : null}

      {/* Before the first reading there is no source and no time to name. */}
      {isWaiting ? null : <footer className="provider-card__footer">
        {/* The trend of the headline limit: a card without one has none, and
            manual and remote readings never enter local history. */}
        {isManual || isRelayed(provider) || !primary ? null : <div>
          <span className="eyebrow">Past 24 hours</span>
          {trend && trend.filter((point) => point !== null).length > 1 ? (
            <div className="micro-bars" role="img" aria-label={describeTrend(trend)}>
              {trend.map((value, index) =>
                value === null ? (
                  <i key={index} className="micro-bars__gap" />
                ) : (
                  <i key={index} style={{ height: `${Math.max(8, value)}%` }} />
                ),
              )}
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
      </footer>}
    </article>
  );
});
