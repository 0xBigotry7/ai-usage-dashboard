import { useMemo } from "react";
import type { CopySummaryInput } from "../../lib/copy-summary";
import {
  buildResetLookup,
  buildTrendBars,
  providerRisk,
} from "../../lib/provider-selectors";
import type { HistoryPoint, Provider, UsagePayload } from "../../lib/usage-types";

const EMPTY_PROVIDERS: Provider[] = [];

/**
 * Memoized read-models over the usage payload that multiple dashboard
 * sections share: hidden-provider filtering, the split between subscription
 * plans and prepaid balances, the per-window reset lookup, the 24-hour trend
 * of every plan card, the warning-risk count, and the copy-summary input.
 */
export function useDashboardModel({
  data,
  history,
  hiddenProviders,
  warningThreshold,
  now,
}: {
  data: UsagePayload | null;
  history: HistoryPoint[];
  hiddenProviders: string[];
  warningThreshold: number;
  /** Ticking clock from useUsageData: a limit stops counting once it resets. */
  now: number;
}) {
  const providers = data?.providers ?? EMPTY_PROVIDERS;
  const hasData = data !== null;
  const generatedAt = data?.generatedAt ?? null;

  const hiddenSet = useMemo(() => new Set(hiddenProviders), [hiddenProviders]);

  const visibleProviders = useMemo(
    () => providers.filter((provider) => !hiddenSet.has(provider.id)),
    [providers, hiddenSet],
  );

  // A prepaid balance has no quota window to draw, so it leaves the card
  // grid for its own strip. Health, tokens and the copied summary still
  // count every visible source.
  const { planProviders, prepaidProviders } = useMemo(
    () => ({
      planProviders: visibleProviders.filter(
        (provider) => provider.billing !== "prepaid",
      ),
      prepaidProviders: visibleProviders.filter(
        (provider) => provider.billing === "prepaid",
      ),
    }),
    [visibleProviders],
  );

  // Resolve every reset once per payload; cards, the next-reset overview,
  // and the copy summary all read this map instead of re-deriving.
  const resolvedResets = useMemo(
    () => buildResetLookup(providers, history),
    [providers, history],
  );

  const trends = useMemo(
    () => buildTrendBars(planProviders, history),
    [planProviders, history],
  );

  // Only the plan cards mark a quota warning, so only they are counted: the
  // overview must not point at a source that shows none.
  const riskCount = useMemo(
    () =>
      planProviders.filter(
        (provider) =>
          providerRisk(provider, warningThreshold, now) !== "normal",
      ).length,
    [planProviders, warningThreshold, now],
  );

  const summary = useMemo<CopySummaryInput | null>(
    () =>
      hasData
        ? {
            generatedAt,
            providers: visibleProviders,
            resets: resolvedResets,
          }
        : null,
    [hasData, generatedAt, visibleProviders, resolvedResets],
  );

  return {
    visibleProviders,
    planProviders,
    prepaidProviders,
    resolvedResets,
    trends,
    riskCount,
    summary,
  };
}
