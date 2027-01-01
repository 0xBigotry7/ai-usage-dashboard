import { memo, useMemo } from "react";
import { formatAge, formatCountdown, formatUpdated } from "../../lib/format";
import {
  healthSummary,
  lookupReset,
  pickNextReset,
  type ResetLookup,
} from "../../lib/provider-selectors";
import {
  REFRESH_SECONDS,
  describeLoadFailure,
  type LoadFailure,
} from "../../lib/usage-load";
import type { Provider, UsagePayload } from "../../lib/usage-types";

// Two missed loads: the snapshot on screen is no longer the present.
const SNAPSHOT_OLD_MS = 2 * REFRESH_SECONDS * 1000;

/** One line for the whole page: is it live, when was it read, what resets next. */
export const OverviewStrip = memo(function OverviewStrip({
  data,
  providers,
  hiddenCount,
  resets,
  riskCount,
  now,
  failure,
  hosted,
}: {
  data: UsagePayload | null;
  /** Providers currently visible on the dashboard. */
  providers: Provider[];
  /** Sources switched off under Manage. */
  hiddenCount: number;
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
    // A window without a reading has no allowance that could come back.
    const upcoming = providers.flatMap((provider) =>
      provider.windows
        .filter((window) => window.usedPercent !== null)
        .map((window) => ({
          ...lookupReset(resets, provider.id, window),
          provider,
          window,
        })),
    );
    return pickNextReset(upcoming, now);
  }, [now, resets, providers]);

  const waiting = !data || data.collector.state === "starting";
  // The collector answered, and its first round is still under way. After a
  // restart the old cards stay, with the time they were read.
  const firstRound = waiting && data?.generatedAt === null && providers.length > 0;
  const troubled = health.stale > 0 || health.unavailable > 0 || riskCount > 0;
  const live = health.live + health.remote > 0;
  // Each count is its own fact: one source that cannot be read must not hide
  // two that are about to run out.
  // A failed load leads with its cause, the same words as the alert below;
  // any cards on screen are then the snapshot from before it.
  const headline = failure
    ? describeLoadFailure(failure, hosted).title
    : waiting
      ? firstRound
        ? "Taking the first readings…"
        : hosted
          ? "Waiting for data"
          : "Waiting for collector"
      : troubled
        ? [health.text, riskCount ? `${riskCount} low on quota` : ""]
            .filter(Boolean)
            .join(" · ")
        : health.reading
          ? "Taking the first readings…"
          : live
            ? "Collecting live"
            : providers.length
              ? "No reading yet"
              : "Nothing to show";
  const tone = failure
    ? "danger"
    : waiting
      ? "idle"
      : troubled
        ? "warning"
        : live && !health.reading
          ? "live"
          : "idle";
  const names = [
    // First, where the line's cut-off end cannot swallow it.
    hiddenCount && providers.length ? `${hiddenCount} hidden` : "",
    ...providers.map((provider) => provider.name),
  ]
    .filter(Boolean)
    .join(" · ");
  const snapshotOld =
    Boolean(data?.generatedAt) &&
    now - Date.parse(data?.generatedAt || "") > SNAPSHOT_OLD_MS;

  return (
    <section
      className="overview-strip"
      id="main-content"
      tabIndex={-1}
      aria-label="Collector status"
    >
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
        <div className="overview-strip__figure">
          <strong>{firstRound ? "reading now" : formatUpdated(data?.generatedAt || null)}</strong>
          {snapshotOld ? (
            <small className="overview-strip__old">
              {formatAge(data?.generatedAt || null, now)}
            </small>
          ) : null}
        </div>
      </div>
      <div className="overview-strip__reset">
        <span className="eyebrow">Next reset</span>
        <div className="overview-strip__figure">
          <strong>
            {nextReset?.estimated ? "est. " : ""}
            {nextReset ? formatCountdown(nextReset.resetsAt, now) : "waiting for data"}
          </strong>
          {nextReset ? (
            <small>
              {nextReset.provider.name} · {nextReset.window.label}
            </small>
          ) : null}
        </div>
      </div>
      <div className="privacy-lock">
        <span aria-hidden="true">●</span>
        {hosted
          ? "Sanitized snapshots only · no credentials stored here"
          : "Credentials are never uploaded to BurnRings"}
      </div>
    </section>
  );
});
