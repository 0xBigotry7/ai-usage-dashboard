import { memo } from "react";
import { describeLoadFailure, type LoadFailure } from "../../lib/usage-load";

/** Inline alert for a failed load: what went wrong, and what to do about it. */
export const ConnectionAlert = memo(function ConnectionAlert({
  failure,
  hosted,
  retrying,
  onRetry,
}: {
  failure: LoadFailure | null;
  hosted: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  if (!failure) return null;
  const { title, detail } = describeLoadFailure(failure, hosted);
  return (
    <div className="connection-alert" role="alert">
      <span aria-hidden="true">!</span>
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
      <button type="button" onClick={onRetry} aria-disabled={retrying}>
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
});
