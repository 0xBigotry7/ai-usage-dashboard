import { memo, useMemo } from "react";
import { formatCountdown, formatUpdated } from "../../lib/format";
import {
  healthSummary,
  lookupReset,
  pickNextReset,
  type ResetLookup,
} from "../../lib/provider-selectors";
import { describeLoadFailure, type LoadFailure } from "../../lib/usage-load";
import type { Provider, UsagePayload } from "../../lib/usage-types";

/** One line for the whole page: is it live, when was it read, what resets next. */
export const OverviewStrip = memo(function OverviewStrip({
  data,
  providers,
  resets,
  riskCount,
  now,
  failure,
  hosted,
}: {
  data: UsagePayload | null;
  /** Providers currently visible on the dashboard. */
  providers: Provider[];
  resets: ResetLookup;
  riskCount: number;
  /** Ticking clock from useUsageData, so the counts age without new data. */
  now: number;
  /** Why the last load failed, if it did. */
  failure: LoadFailure | null;
  hosted: boolean;
}) {
  const health = useMemo(() => healthSummary(providers, now), [providers, now]);

  const nextReset = useMemo(() => {
    const upcoming = providers.flatMap((provider) =>
      provider.windows.map((window) => ({
        ...lookupReset(resets, provider.id, window),
        window,
      })),
    );
    return pickNextReset(upcoming, now);
  }, [now, resets, providers]);

  const waiting = !data || data.collector.state === "starting";
  const troubled = health.stale > 0 || health.unavailable > 0 || riskCount > 0;
  // Each count is its own fact: one source that cannot be read must not hide
  // two that are about to run out.
  // A failed load leads with its cause, the same words as the alert below;
  // any cards on screen are then the snapshot from before it.
  const headline = failure
    ? describeLoadFailure(failure, hosted).title
    : waiting
      ? hosted
        ? "Waiting for data"
        : "Waiting for collector"
      : troubled
        ? [health.text, riskCount ? `${riskCount} low on quota` : ""]
            .filter(Boolean)
            .join(" · ")
        : providers.length
          ? "Collecting live"
          : "Nothing to show";
  const tone = failure
    ? "danger"
    : waiting || !providers.length
      ? "idle"
      : troubled
        ? "warning"
        : "live";
  const names = providers.map((provider) => provider.name).join(" · ");

  return (
    <section className="overview-strip" aria-label="Collector status">
      <div>
        <span className={`overview-strip__dot overview-strip__dot--${tone}`} />
        <p>
          <b>{headline}</b>
          <span title={names || undefined}>
            {names ||
              (waiting
                ? "Waiting for data"
                : data.providers.length
                  ? "Every source is hidden"
                  : "No sources connected")}
          </span>
        </p>
      </div>
      <div className="overview-strip__reset">
        <span className="eyebrow">{hosted ? "Last upload" : "Collector checked"}</span>
        <strong>{formatUpdated(data?.generatedAt || null)}</strong>
      </div>
      <div className="overview-strip__reset">
        <span className="eyebrow">Next reset</span>
        <strong>
          {nextReset?.estimated ? "est. " : ""}
          {nextReset ? formatCountdown(nextReset.resetsAt, now) : "waiting for data"}
        </strong>
      </div>
      <div className="privacy-lock">
        <span aria-hidden="true">●</span>
        {hosted
          ? "Sanitized snapshots only · no credentials stored here"
          : "Credentials never leave this machine"}
      </div>
    </section>
  );
});
