/** Builds the sanitized plain-text summary copied from the topbar. */
import {
  clamp,
  formatAge,
  formatCountdown,
  formatPercent,
  formatProviderBalance,
  formatTokens,
  formatUpdated,
} from "./format";
import {
  getPeakWindow,
  getPreferredTokenUsage,
  getPrimaryWindow,
  isWindowExpired,
  lookupReset,
  providerHealth,
  providerStateLabel,
  tokenPeriodLabel,
  type ResetLookup,
} from "./provider-selectors";
import type { Provider } from "./usage-types";

export type CopySummaryInput = {
  generatedAt: string | null;
  /** Providers currently visible on the dashboard. */
  providers: Provider[];
  resets: ResetLookup;
};

/**
 * What one source has to say, in the order the page ranks it: a prepaid
 * balance, then its limits, then any other balance, then a token count.
 */
function usageText(provider: Provider, resets: ResetLookup) {
  const balance = provider.balance
    ? `${provider.balance.label} ${formatProviderBalance(provider.balance)}`
    : null;
  if (provider.billing === "prepaid" && balance) return balance;

  // The headline limit, and the one closest to running out when that is
  // another: a spent 5-hour limit must not be copied as "Weekly 100%".
  const primary = getPrimaryWindow(provider);
  const tightest = getPeakWindow(provider);
  const limits = [primary, tightest === primary ? null : tightest].flatMap(
    (window) => {
      if (!window || window.usedPercent === null) return [];
      const reset = lookupReset(resets, provider.id, window);
      // The same figure the cards show: what is left, not what is used.
      return `${window.label} ${formatPercent(clamp(100 - window.usedPercent))} remaining${
        isWindowExpired(window)
          ? " · reset passed, awaiting refresh"
          : reset.resetsAt
            ? // Same mark as on the card when the time is inferred from history.
              ` · resets ${reset.estimated ? "≈ " : ""}${formatCountdown(reset.resetsAt)}`
            : ""
      }`;
    },
  );
  if (limits.length) return limits.join("; ");
  if (balance) return balance;

  const tokens = getPreferredTokenUsage(provider);
  if (tokens) {
    return `${tokenPeriodLabel(tokens)} ${tokens.estimated ? "≈" : ""}${formatTokens(tokens.totalTokens)} tokens`;
  }
  return providerStateLabel(provider);
}

export function buildCopySummary({
  generatedAt,
  providers,
  resets,
}: CopySummaryInput): string {
  const lines = [
    `AI Usage Dashboard · ${formatUpdated(generatedAt)}`,
    ...providers.map((provider) => {
      const health = providerHealth(provider);
      const primary = getPrimaryWindow(provider);
      const caveat =
        health === "stale"
          ? // A passed reset is said beside the limit itself.
            primary && isWindowExpired(primary)
            ? ""
            : ` · stale, read ${formatAge(provider.updatedAt)}`
          : health === "unavailable" && primary
            ? ` · ${providerStateLabel(provider)}`
            : "";
      return `${provider.name}: ${usageText(provider, resets)}${caveat}`;
    }),
  ];
  return lines.join("\n");
}
