import { memo } from "react";
import { exactTokens, formatTokens } from "../../lib/format";
import {
  getTokenEstimates,
  isRelayed,
  tokenPeriodLabel,
  tokenScopeLabel,
} from "../../lib/provider-selectors";
import type { Provider, TokenUsage } from "../../lib/usage-types";
import { TokenComposition } from "./TokenComposition";

type TokenOverviewEntry = {
  provider: Provider;
  usage: TokenUsage;
};

const WEEK_PERIODS = ["weekly_cycle", "rolling_7d", "last_7_days"] as const;
type RecordedPeriod = "today" | (typeof WEEK_PERIODS)[number];

const DAY_MS = 86_400_000;

const isRecorded = (usage: TokenUsage) =>
  usage.basis === "session_logs" || usage.basis === "api_usage";

// A "today" that began more than a day ago was counted on an earlier day. A
// relayed card keeps its last one until its machine reports again. The start
// is compared with a full day, not with midnight here: the machine that
// counted may be in another time zone.
function isPast(usage: TokenUsage, now: number) {
  return (
    usage.periodId === "today" &&
    Boolean(usage.periodStartAt) &&
    Date.parse(usage.periodStartAt || "") + DAY_MS <= now
  );
}

// One reading per provider and period. The account-wide API figure beats this
// machine's logs, which miss whatever was used elsewhere.
function findRecordedUsage(
  provider: Provider,
  periodId: RecordedPeriod,
  now: number,
) {
  const matches = getTokenEstimates(provider).filter(
    (usage) =>
      usage.periodId === periodId && isRecorded(usage) && !isPast(usage, now),
  );
  return (
    matches.find((usage) => usage.basis === "api_usage") ||
    matches.find((usage) => usage.basis === "session_logs") ||
    null
  );
}

function findRecordedWeekUsage(provider: Provider, now: number) {
  for (const periodId of WEEK_PERIODS) {
    const found = findRecordedUsage(provider, periodId, now);
    if (found) return found;
  }
  return null;
}

function recordedEntries(
  providers: Provider[],
  period: "today" | "week",
  now: number,
) {
  return providers
    .map((provider) => ({
      provider,
      usage:
        period === "today"
          ? findRecordedUsage(provider, "today", now)
          : findRecordedWeekUsage(provider, now),
    }))
    .filter(
      (entry): entry is TokenOverviewEntry => Boolean(entry.usage),
    );
}

function tokenEntriesTotal(entries: TokenOverviewEntry[]) {
  return entries.reduce((sum, { usage }) => sum + usage.totalTokens, 0);
}

/**
 * Who is in the sum, and who is not and why. A source that counts over another
 * period (Claude Code: the past 7 days) is named with that period, because its
 * card shows a figure and "no data" would deny it. A source with no token
 * records at all, such as a prepaid balance, is not mentioned.
 */
function recordedCoverage(
  entries: TokenOverviewEntry[],
  providers: Provider[],
  remote: boolean,
  now: number,
  annotatePeriods = false,
) {
  const counted = new Set(entries.map(({ provider }) => provider.id));
  const elsewhere: string[] = [];
  const past: string[] = [];
  for (const provider of providers) {
    if (counted.has(provider.id)) continue;
    const recorded = getTokenEstimates(provider).filter(isRecorded);
    if (recorded.some((usage) => isPast(usage, now))) {
      past.push(provider.name);
    } else if (recorded.length) {
      // The week-scale figure if there is one: it is the nearer match for
      // either tile.
      const shown =
        recorded.find((usage) => usage.periodId !== "today") || recorded[0];
      elsewhere.push(
        `${provider.name} (${tokenPeriodLabel(shown).toLowerCase()})`,
      );
    }
  }
  return [
    entries.length
      ? entries
          .map(({ provider, usage }) => {
            const scope = tokenScopeLabel(
              usage,
              remote || isRelayed(provider),
            );
            return annotatePeriods
              ? `${provider.name} · ${tokenPeriodLabel(usage).toLowerCase()}, ${scope}`
              : `${provider.name} · ${scope}`;
          })
          .join("; ")
      : "No token records for this period yet",
    elsewhere.length
      ? `counted over another period on the card: ${elsewhere.join(", ")}`
      : "",
    past.length ? `last count is from an earlier day: ${past.join(", ")}` : "",
    // Why the sum carries "≈", in the collector's words, each reason once.
    ...new Set(entries.flatMap(({ usage }) => usage.coverageNote || [])),
  ]
    .filter(Boolean)
    .join("; ");
}

// Only when every source splits its count: an input + output line that leaves
// one out would not add up to the total beside it.
function overviewComposition(entries: TokenOverviewEntry[]) {
  if (
    !entries.length ||
    !entries.every(
      ({ usage }) =>
        typeof usage.inputTokens === "number" &&
        typeof usage.outputTokens === "number",
    )
  ) {
    return null;
  }
  return {
    inputTokens: entries.reduce(
      (sum, { usage }) => sum + (usage.inputTokens || 0),
      0,
    ),
    outputTokens: entries.reduce(
      (sum, { usage }) => sum + (usage.outputTokens || 0),
      0,
    ),
  };
}

/** Token totals across providers, in three layers that are never summed. */
export const TokenOverview = memo(function TokenOverview({
  providers,
  loading,
  remote,
  now,
}: {
  providers: Provider[];
  /** No snapshot yet: there is nothing to say about tokens either way. */
  loading: boolean;
  /** The hosted copy: every count was taken on some other machine. */
  remote: boolean;
  /** Ticking clock from useUsageData. */
  now: number;
}) {
  const todayEntries = recordedEntries(providers, "today", now);
  const weeklyEntries = recordedEntries(providers, "week", now);
  const hasCycleEntries = weeklyEntries.some(
    ({ usage }) => usage.periodId === "weekly_cycle",
  );
  const hasRollingEntries = weeklyEntries.some(
    ({ usage }) => usage.periodId !== "weekly_cycle",
  );
  const mixedWeekPeriods = hasCycleEntries && hasRollingEntries;
  const weeklyLabel =
    !weeklyEntries.length || !hasRollingEntries
      ? "Recorded this subscription cycle"
      : !hasCycleEntries
        ? "Tokens recorded past 7 days"
        : "Recorded this cycle / 7 days";
  const quotaEntries = providers
    .map((provider) => ({
      provider,
      usage:
        getTokenEstimates(provider).find(
          (usage) => usage.basis === "quota_percentage",
        ) || null,
    }))
    .filter(
      (entry): entry is TokenOverviewEntry =>
        Boolean(
          entry.usage &&
            typeof entry.usage.capacityTokens === "number" &&
            entry.usage.capacityTokens > 0,
        ),
    );
  const todayComposition = overviewComposition(todayEntries);
  const weeklyComposition = overviewComposition(weeklyEntries);
  const layers = [
    {
      id: "today",
      label: "Tokens recorded today",
      total: tokenEntriesTotal(todayEntries),
      entries: todayEntries,
      composition: todayComposition,
      caption: recordedCoverage(todayEntries, providers, remote, now),
      estimated: todayEntries.some(({ usage }) => usage.estimated),
    },
    {
      id: "weekly",
      label: weeklyLabel,
      total: tokenEntriesTotal(weeklyEntries),
      entries: weeklyEntries,
      composition: weeklyComposition,
      caption: recordedCoverage(
        weeklyEntries,
        providers,
        remote,
        now,
        mixedWeekPeriods,
      ),
      estimated: weeklyEntries.some(({ usage }) => usage.estimated),
    },
    {
      id: "quota",
      label: "Quota conversion",
      total: tokenEntriesTotal(quotaEntries),
      entries: quotaEntries,
      composition: null,
      caption: quotaEntries.length
        ? `${quotaEntries
            .map(({ provider }) => provider.name)
            .join(", ")} · percentage × calibrated capacity`
        : "No subscription capacity configured for conversion yet",
      estimated: true,
    },
  ];

  const visible = loading ? layers : layers.filter((layer) => layer.entries.length);
  if (!visible.length) return null;

  return (
    <section className="token-overview" aria-label="Token usage overview">
      <header className="token-overview__heading">
        <div>
          <span className="eyebrow">Token usage</span>
        </div>
        {visible.some((layer) => layer.composition) && (
          <small>Input + output = total</small>
        )}
      </header>
      <div className="token-overview__layers">
        {visible.map((layer) => (
          <article
            className={`token-overview__layer token-overview__layer--${layer.id}`}
            key={layer.id}
          >
            <span>{layer.label}</span>
            {loading ? (
              <div className="loading-lines" aria-busy="true">
                <span />
                <span />
              </div>
            ) : (
              <>
                <strong
                  title={
                    layer.entries.length ? exactTokens(layer.total) : undefined
                  }
                >
                  {`${layer.estimated ? "≈" : ""}${formatTokens(layer.total)}`}
                </strong>
                {layer.composition ? (
                  <TokenComposition
                    compact
                    inputTokens={layer.composition.inputTokens}
                    outputTokens={layer.composition.outputTokens}
                  />
                ) : null}
                <small>{layer.caption}</small>
              </>
            )}
          </article>
        ))}
      </div>
      {visible.length > 1 && visible.some((layer) => layer.id === "quota") && (
        <p className="token-overview__note">Quota conversion is an estimate. Counts for overlapping periods are shown separately.</p>
      )}
    </section>
  );
});
