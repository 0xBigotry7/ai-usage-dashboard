import { memo } from "react";
import {
  clamp,
  formatAge,
  formatCountdown,
  formatPercent,
  formatProviderBalance,
  formatResetDate,
  formatTokens,
} from "../../lib/format";
import {
  getPeakWindow,
  getPreferredTokenUsage,
  getTightestWindows,
  isAwaited,
  isWindowExpired,
  lookupReset,
  providerHealth,
  providerRisk,
  providerStateLabel,
  riskLabel,
  tokenPeriodLabel,
  windowRisk,
  type ResetLookup,
} from "../../lib/provider-selectors";
import type { Provider, WindowUsage } from "../../lib/usage-types";
import { ProviderLogo, brandAccent } from "../provider-logo";

// As many meters as fit a tile on a 480×320 screen.
const TILE_WINDOWS = 3;

// "Claude and GPT models · 5 hours" and "… · Weekly" differ only at the end,
// which is the part a narrow tile cuts off. Lead with it.
function tileLabel(label: string) {
  return label.split(" · ").reverse().join(" · ");
}

// A countdown, not a date: it fits a narrow tile, and a screen across the
// room is read at a glance. The words in <i> go first when the tile is too
// narrow for all of it; what stays still reads true beside "62% left".
function TileReset({
  window,
  reset,
  now,
}: {
  window: WindowUsage;
  reset: { resetsAt: string | null; estimated: boolean };
  now: number;
}) {
  if (isWindowExpired(window, now)) return <small>reset passed</small>;
  if (window.resetDate) {
    return (
      <small>
        <i>resets </i>
        {formatResetDate(window.resetDate)}
      </small>
    );
  }
  if (!reset.resetsAt) {
    return (
      <small>
        no reset<i> time</i>
      </small>
    );
  }
  return (
    <small>
      {reset.estimated ? "est. " : ""}
      <i>resets </i>
      {formatCountdown(reset.resetsAt, now)}
    </small>
  );
}

/** One provider on the always-on display, sized to be read across a desk. */
export const DisplayProviderTile = memo(function DisplayProviderTile({
  provider,
  resets,
  warningThreshold,
  unreachable,
  now,
}: {
  provider: Provider;
  resets: ResetLookup;
  warningThreshold: number;
  /** The last load failed: the tile shows what was read before. */
  unreachable: boolean;
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
}) {
  const windows = getTightestWindows(provider, TILE_WINDOWS);
  const usage = getPreferredTokenUsage(provider);
  const models = usage?.models.slice(0, 2) || [];
  const risk = providerRisk(provider, warningThreshold, now);
  const peakWindow = getPeakWindow(provider, now);
  const health = providerHealth(provider, now);
  // A prepaid source is its balance, as on the main page, even when its key
  // also has a spending limit.
  const balance =
    provider.billing === "prepaid" || !windows.length ? provider.balance : null;
  const awaited = isAwaited(provider);
  // One word for the tile, worst news first.
  const [state, tone] =
    awaited ? [provider.state === "waiting" ? "READING" : "NO READING", "manual"] :
    health === "unavailable"
      ? ["UNAVAILABLE", "danger"]
      : health === "stale"
        ? ["STALE", provider.passive ? "manual" : "warning"]
        : unreachable
          ? ["LAST KNOWN", "warning"]
          : risk !== "normal" && peakWindow
            ? [
                riskLabel(peakWindow).toUpperCase(),
                risk === "critical" ? "danger" : "warning",
              ]
            : provider.sourceKind === "manual"
              ? // Typed in by hand, perhaps days ago: not a live reading.
                ["MANUAL", "manual"]
              : ["LIVE", "live"];

  return (
    <article
      className={`display-provider display-provider--${risk} ${health === "stale" ? "display-provider--stale" : ""}`}
      aria-label={provider.name}
      data-provider={provider.id}
      style={{ "--provider-accent": brandAccent(provider) } as React.CSSProperties}
    >
      <header className="display-provider__header">
        <ProviderLogo provider={provider} className="provider-logo--display" />
        <div>
          <strong>{provider.name}</strong>
          <small>
            <b className={`display-provider__state display-provider__state--${tone}`}>
              {state}
            </b>
            {provider.plan ? ` · ${provider.plan}` : ""}
          </small>
        </div>
      </header>

      {balance ? (
        <div className="display-balance">
          <span>{balance.label}</span>
          <strong>{formatProviderBalance(balance)}</strong>
        </div>
      ) : windows.length ? (
        <div
          className={`display-windows ${windows.length > 1 ? "display-windows--rows" : ""}`}
        >
          {windows.map((window) => {
            const remaining = clamp(100 - (window.usedPercent ?? 0));
            return (
              <div
                className={`display-window display-window--${windowRisk(window, warningThreshold, now)}`}
                key={window.id}
              >
                <span>{tileLabel(window.label)}</span>
                <p>
                  <strong>
                    {formatPercent(remaining)} <small>left</small>
                  </strong>
                  <TileReset
                    window={window}
                    reset={lookupReset(resets, provider.id, window)}
                    now={now}
                  />
                </p>
                <div
                  className="display-meter"
                  role="progressbar"
                  aria-label={`${provider.name} ${window.label} remaining`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={remaining}
                >
                  <i style={{ width: `${remaining}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      ) : health !== "unavailable" && usage ? (
        // A source that only counts tokens: the count is its one figure.
        <div className="display-balance">
          <span>{tokenPeriodLabel(usage)} · tokens</span>
          <strong>
            {usage.estimated ? "≈" : ""}
            {formatTokens(usage.totalTokens)}
          </strong>
        </div>
      ) : (
        <div className="display-no-metric">
          <strong>{awaited ? "—" : providerStateLabel(provider, now)}</strong>
          <span>
            {provider.message || "No displayable metrics from this source"}
          </span>
        </div>
      )}

      <footer className="display-provider__footer">
        {/* Left out, not "no stats yet", for a source that never has any. */}
        {models.length && usage ? (
          <div className="display-models">
            {models.map((model) => (
              <div key={model.id}>
                <span>{model.label}</span>
                <strong>
                  {model.usedPercent !== undefined
                    ? `${formatPercent(model.usedPercent)} · `
                    : ""}
                  {usage.estimated ? "≈" : ""}
                  {formatTokens(model.estimatedTokens)}
                </strong>
              </div>
            ))}
          </div>
        ) : null}
        <span className="display-provider__freshness">
          {/* Which period the token figures cover: the collector falls back
              from today to the week, and the number jumps with it. */}
          {models.length && usage ? <b>{tokenPeriodLabel(usage)}</b> : null}
          {awaited ? null : formatAge(provider.updatedAt, now)}
        </span>
      </footer>
    </article>
  );
});
