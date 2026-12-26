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
  /** Optional clock override; defaults to Date.now() once per summary call. */
  now?: number;
};

/**
 * What one source has to say, in the order the page ranks it: a prepaid
 * balance, then its limits, then any other balance, then a token count.
 */
function usageText(provider: Provider, resets: ResetLookup, now: number) {
  const balance = provider.balance
    ? `${provider.balance.label} ${formatProviderBalance(provider.balance)}`
    : null;
  if (provider.billing === "prepaid" && balance) return balance;

  // The headline limit, and the one closest to running out when that is
  // another: a spent 5-hour limit must not be copied as "Weekly 100%".
  const primary = getPrimaryWindow(provider);
  const tightest = getPeakWindow(provider, now);
  const limits = [primary, tightest === primary ? null : tightest].flatMap(
    (window) => {
      if (
        !window ||
        typeof window.usedPercent !== "number" ||
        !Number.isFinite(window.usedPercent)
      ) {
        return [];
      }
      const reset = lookupReset(resets, provider.id, window);
      const resetPassed =
        isWindowExpired(window, now) ||
        (Boolean(reset.resetsAt) && Date.parse(reset.resetsAt || "") <= now);
      // The same figure the cards show: what is left, not what is used.
      return `${window.label} ${formatPercent(clamp(100 - window.usedPercent))} remaining${
        resetPassed
          ? " · reset passed, awaiting refresh"
          : reset.resetsAt
            ? // Same mark as on the card when the time is inferred from history.
              ` · resets ${reset.estimated ? "≈ " : ""}${formatCountdown(reset.resetsAt, now)}`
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
  return providerStateLabel(provider, now);
}

export function buildCopySummary({
  generatedAt,
  providers,
  resets,
  now = Date.now(),
}: CopySummaryInput): string {
  const referenceNow = Number.isFinite(now) ? now : Date.now();
  const lines = [
    `AI Usage Dashboard · ${formatUpdated(generatedAt)}`,
    ...providers.map((provider) => {
      const health = providerHealth(provider, referenceNow);
      const primary = getPrimaryWindow(provider);
      const caveat =
        health === "stale"
          ? // A passed reset is said beside the limit itself.
            primary && isWindowExpired(primary, referenceNow)
            ? ""
            : ` · stale, read ${formatAge(provider.updatedAt, referenceNow)}`
          : health === "unavailable" && primary
            ? ` · ${providerStateLabel(provider, referenceNow)}`
            : "";
      return `${provider.name}: ${usageText(provider, resets, referenceNow)}${caveat}`;
    }),
  ];
  return lines.join("\n");
}
