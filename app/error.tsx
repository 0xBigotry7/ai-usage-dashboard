"use client";

/**
 * Shown when the page itself fails to draw. Retry mounts it again, which reads
 * the snapshot again.
 */
export default function PageError({ reset }: { reset: () => void }) {
  return (
    <main className="dashboard" id="main-content" tabIndex={-1}>
      <div className="dashboard__shell">
        <div className="connection-alert" role="alert">
          <span aria-hidden="true">!</span>
          <div>
            <strong>This page could not be drawn</strong>
            <p>
              The usage data held something the page cannot show. Retry reads it
              again; if this stays, the browser console names the fault.
            </p>
          </div>
          <button type="button" onClick={reset}>
            Retry
          </button>
        </div>
      </div>
    </main>
  );
}
