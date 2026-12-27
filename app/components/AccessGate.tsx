import { useEffect, useRef, useState } from "react";
import { BurnRingsMark } from "./BurnRingsMark";
import type { FormEvent } from "react";

const SESSION_TIMEOUT_MS = 15_000;

// What /api/session answers when it turns a code down, and what to tell the
// reader. Only the first is about the code itself.
function refusalMessage(status: number, code: unknown) {
  if (code === "view_code_not_configured") {
    return "This copy of the dashboard has no view code, so nobody can sign in to it. On the computer that runs the collector, open the address ai-usage-hub printed (http://localhost:3000 unless changed). A hosted copy needs its VIEW_TOKEN secret.";
  }
  if (code === "https_required") {
    return "This address is plain HTTP, and the browser keeps the sign-in only over HTTPS. Open the dashboard at its https:// address.";
  }
  if (status === 401) return "Incorrect view code";
  if (status === 429) return "Too many attempts. Wait a moment and try again.";
  return `The dashboard could not check the code (HTTP ${status}). Try again shortly.`;
}

/**
 * Cloud view-code gate. Owns the unlock form state and the /api/session
 * exchange; `onUnlocked` loads the page once the session cookie is set and
 * says how that went.
 */
export function AccessGate({
  onUnlocked,
}: {
  onUnlocked: () => Promise<"loaded" | "locked" | "failed" | "superseded">;
}) {
  const [viewCode, setViewCode] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!viewCode.trim()) {
      setUnlockError("Enter the view code.");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SESSION_TIMEOUT_MS);
    setUnlocking(true);
    setUnlockError(null);
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: viewCode }),
        signal: controller.signal,
      }).catch(() => null);
      if (abortRef.current !== controller) return;
      if (!response) {
        setUnlockError(
          timedOut
            ? "The dashboard did not answer in time. Check this device's connection and try again."
            : "Cannot reach the dashboard. Check this device's connection.",
        );
        return;
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        if (abortRef.current !== controller) return;
        setUnlockError(refusalMessage(response.status, body?.error));
        return;
      }
      setViewCode("");
      // Accepted, and the very next read is refused: the cookie did not stay.
      if ((await onUnlocked()) === "locked") {
        if (abortRef.current !== controller) return;
        setUnlockError(
          "The code is right, but this browser did not keep the sign-in. Allow cookies for this site and try again.",
        );
      }
    } finally {
      window.clearTimeout(timer);
      if (abortRef.current === controller) {
        abortRef.current = null;
        setUnlocking(false);
      }
    }
  }

  return (
    <section className="access-gate" aria-labelledby="access-title">
      <span className="access-gate__mark" aria-hidden="true">
        <BurnRingsMark />
      </span>
      <span className="eyebrow">LOCAL-FIRST · PRIVATE DISPLAY</span>
      <h1 id="access-title">BurnRings</h1>
      <p>Enter the view code once; this device stays signed in for 30 days.</p>
      <form onSubmit={unlock}>
        <label htmlFor="view-code">View code</label>
        <input
          id="view-code"
          type="password"
          autoComplete="current-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          // The gate is the whole page; there is nothing else to type into.
          autoFocus
          value={viewCode}
          onChange={(event) => setViewCode(event.target.value)}
          placeholder="Enter the view code generated on your machine"
          aria-invalid={unlockError ? true : undefined}
          aria-describedby={unlockError ? "view-code-error" : undefined}
          required
        />
        <button type="submit" disabled={unlocking}>
          {unlocking ? "Verifying…" : "Open dashboard"}
        </button>
      </form>
      {unlockError ? (
        <div className="access-gate__error" id="view-code-error" role="alert">
          {unlockError}
        </div>
      ) : null}
      <small>
        This page only receives sanitized quota snapshots. No AI provider
        credentials are stored.
      </small>
    </section>
  );
}
