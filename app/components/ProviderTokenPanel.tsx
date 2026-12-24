import {
  exactTokens,
  formatNumber,
  formatPercent,
  formatShortDate,
  formatTokens,
} from "../../lib/format";
import {
  tokenBasisLabel,
  tokenPeriodLabel,
  tokenScopeLabel,
} from "../../lib/provider-selectors";
import type { TokenUsage } from "../../lib/usage-types";
import { TokenComposition } from "./TokenComposition";

function tokenEstimateKey(usage: TokenUsage, index: number) {
  return [
    usage.basis,
    usage.periodId || usage.windowId || "unspecified",
    usage.scope || "unspecified",
    index,
  ].join(":");
}

function tokenUsageContext(usage: TokenUsage, relayed: boolean) {
  if (usage.basis === "quota_percentage") {
    return usage.capacityTokens
      ? // One decimal, or the product beside it would not multiply out.
        `${formatPercent(usage.usedPercent ?? null, 1)} × ${formatTokens(
          usage.capacityTokens,
        )} · ${tokenScopeLabel(usage, relayed)}`
      : "No capacity calibration configured; showing quota percentage only";
  }
  // The heading above already names the period; this line adds its start.
  const since =
    usage.periodStartAt && usage.periodId !== "today"
      ? `since ${formatShortDate(usage.periodStartAt)}`
      : null;
  const [count, noun] =
    usage.basis === "api_usage"
      ? [usage.requestCount, "request"]
      : [usage.sessionCount, "session"];
  const activity =
    count === undefined
      ? null
      : `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
  return [since, tokenScopeLabel(usage, relayed), activity]
    .filter(Boolean)
    .join(" · ");
}

// What a model's row adds to its name: how the figure was reached where that
// is not the heading's own words, and whether it stands outside the total.
function modelContext(usage: TokenUsage, model: TokenUsage["models"][number]) {
  const method =
    usage.basis === "quota_percentage"
      ? `${formatPercent(model.usedPercent ?? null, 1)} × ${formatTokens(
          model.capacityTokens ?? null,
        )} weekly capacity`
      : usage.basis === "api_usage" && model.requestCount !== undefined
        ? `${formatNumber(model.requestCount)} official API request${
            model.requestCount === 1 ? "" : "s"
          }`
        : null;
  return [
    method,
    model.countedInTotal ? null : "separate quota, not counted in total",
  ]
    .filter(Boolean)
    .join(" · ");
}

// What was counted comes first, what was converted from a percentage last.
function tokenUsageOrder(usage: TokenUsage) {
  if (usage.periodId === "today" && usage.basis !== "quota_percentage") return 0;
  if (usage.periodId === "weekly_cycle" && usage.basis !== "quota_percentage") {
    return 1;
  }
  if (usage.basis === "api_usage") return 2;
  if (usage.basis === "quota_percentage") return 3;
  return 4;
}

/**
 * Every token estimate a source has, side by side. They measure different
 * things (this machine's logs, the account's API, a share of a calibrated
 * quota), so they are listed with their basis and never added up.
 */
export function ProviderTokenPanel({
  estimates,
  relayed,
}: {
  estimates: TokenUsage[];
  /** The counts were taken on another machine than the one showing them. */
  relayed: boolean;
}) {
  const orderedEstimates = [...estimates].sort(
    (left, right) => tokenUsageOrder(left) - tokenUsageOrder(right),
  );
  return (
    <div className="token-panel">
      <div className="token-panel__heading">
        <span className="eyebrow">Token usage · layered views</span>
        <small>Observed logs and quota conversions are never summed</small>
      </div>
      <div className="token-methods">
        {orderedEstimates.map((usage, index) => (
          <article
            className={`token-method token-method--${usage.periodId || usage.basis}`}
            key={tokenEstimateKey(usage, index)}
          >
            <header>
              <div>
                <span>
                  {tokenPeriodLabel(usage)} · {tokenBasisLabel(usage.basis)}
                </span>
                {usage.basis === "quota_percentage" &&
                !usage.capacityTokens ? (
                  <strong>{formatPercent(usage.usedPercent ?? null)}</strong>
                ) : (
                  <strong title={exactTokens(usage.totalTokens)}>
                    {usage.estimated ? "≈" : ""}
                    {formatTokens(usage.totalTokens)}
                  </strong>
                )}
              </div>
              <small>{tokenUsageContext(usage, relayed)}</small>
            </header>
            {/* Why the total above carries "≈". */}
            {usage.coverageNote ? (
              <p className="token-method__note">{usage.coverageNote}</p>
            ) : null}
            <TokenComposition
              inputTokens={usage.inputTokens}
              outputTokens={usage.outputTokens}
              cachedInputTokens={usage.cachedInputTokens}
              reasoningOutputTokens={usage.reasoningOutputTokens}
            />
            <div className="token-models">
              {usage.models.map((model) => {
                const context = modelContext(usage, model);
                return (
                <div className="token-model" key={model.id}>
                  <div>
                    <span title={model.label}>{model.label}</span>
                    {context ? <small>{context}</small> : null}
                    <TokenComposition
                      compact
                      inputTokens={model.inputTokens}
                      outputTokens={model.outputTokens}
                      cachedInputTokens={model.cachedInputTokens}
                      reasoningOutputTokens={model.reasoningOutputTokens}
                    />
                  </div>
                  <strong title={exactTokens(model.estimatedTokens)}>
                    {usage.estimated ? "≈" : ""}
                    {formatTokens(model.estimatedTokens)}
                  </strong>
                </div>
                );
              })}
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
