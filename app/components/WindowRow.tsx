import {
  clamp,
  formatNumber,
  formatPercent,
  formatQuotaReset,
  formatResetDate,
} from "../../lib/format";
import { isWindowExpired, type ResolvedReset } from "../../lib/provider-selectors";
import type { WindowUsage } from "../../lib/usage-types";

/**
 * One limit: what is left, a meter, and when it resets. `compact` drops the
 * heading when the card has a single window and the hero already shows it.
 */
export function WindowRow({
  window,
  reset,
  showReset = true,
  compact = false,
  now,
}: {
  window: WindowUsage;
  reset: ResolvedReset;
  showReset?: boolean;
  compact?: boolean;
  now?: number;
}) {
  const remaining = clamp(100 - (window.usedPercent ?? 0));
  const hasCounts = Number.isFinite(window.used) && Number.isFinite(window.limit);
  const hasReset = showReset && (window.resetDate || reset.resetsAt);
  // Past its reset, the figure belongs to the previous cycle.
  const expired = isWindowExpired(window, now);
  return (
    <div className={compact ? "window-row window-row--compact" : "window-row"}>
      {!compact ? <div className="window-row__top">
        <span className="window-row__label">{window.label}</span>
        {window.usedPercent !== null ? (
          <div className="window-row__figures">
            <span><b>{formatPercent(remaining)}</b> remaining</span>
          </div>
        ) : null}
      </div> : null}
      {window.usedPercent !== null ? <div
        className="meter"
        role="progressbar"
        aria-label={`${window.label} remaining`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={remaining}
      >
        <span style={{ width: `${remaining}%` }} />
      </div> : null}
      {hasReset || hasCounts ? <div className="window-row__detail">
        {hasReset && expired ? <span>Reset passed · awaiting refresh</span> : hasReset ? <span>
          {reset.estimated ? "Estimated reset " : "Resets "}
          <time dateTime={window.resetDate ?? reset.resetsAt ?? undefined}>
            {window.resetDate ? formatResetDate(window.resetDate) : reset.resetsAt ? formatQuotaReset(reset.resetsAt) : null}
          </time>
        </span> : null}
        {hasCounts ? (
          // Named, because the figures above it say what is left.
          <span>
            {formatNumber(window.used)} of {formatNumber(window.limit)} used
          </span>
        ) : null}
      </div> : null}
    </div>
  );
}
