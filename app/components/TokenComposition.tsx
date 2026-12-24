import { exactTokens, formatTokens } from "../../lib/format";

/**
 * "Input + Output = Total". Cached input is part of the input and reasoning is
 * part of the output, so both are named below the sum, not added to it.
 */
export function TokenComposition({
  inputTokens,
  outputTokens,
  cachedInputTokens,
  reasoningOutputTokens,
  compact = false,
}: {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
  compact?: boolean;
}) {
  if (
    typeof inputTokens !== "number" ||
    typeof outputTokens !== "number"
  ) {
    return null;
  }
  return (
    <div className={`token-composition ${compact ? "token-composition--compact" : ""}`}>
      <div>
        <span>
          Input <b title={exactTokens(inputTokens)}>{formatTokens(inputTokens)}</b>
        </span>
        <i>+</i>
        <span>
          Output <b title={exactTokens(outputTokens)}>{formatTokens(outputTokens)}</b>
        </span>
        <i>=</i>
        <span>Total</span>
      </div>
      {!compact &&
      (typeof cachedInputTokens === "number" ||
        typeof reasoningOutputTokens === "number") ? (
        <small>
          {typeof cachedInputTokens === "number"
            ? `incl. cached input ${formatTokens(cachedInputTokens)}`
            : ""}
          {typeof cachedInputTokens === "number" &&
          typeof reasoningOutputTokens === "number"
            ? " · "
            : ""}
          {typeof reasoningOutputTokens === "number"
            ? `incl. reasoning output ${formatTokens(reasoningOutputTokens)}`
            : ""}
          {" · "}
          {typeof cachedInputTokens !== "number"
            ? "reasoning output is part of the output, not added twice"
            : typeof reasoningOutputTokens !== "number"
              ? "cached input is part of the input, not added twice"
              : "cached input and reasoning output are subsets, not added twice"}
        </small>
      ) : null}
    </div>
  );
}
