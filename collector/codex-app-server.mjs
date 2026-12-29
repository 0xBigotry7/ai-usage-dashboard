import { clientEnvironment, HUB_VERSION, numberOrNull } from "./shared.mjs";
import { runJsonRpcLineProcess, sanitizeErrorText } from "./provider-refresh.mjs";

// Asks the Codex CLI for the account's rate limits over its app-server
// protocol (JSON-RPC, one message per line on stdio). The CLI owns the
// sign-in and renews it, so this keeps working after the access token in
// auth.json has expired, and the collector never handles a token.
export function readCodexRateLimits(binary, env = process.env, timeoutMs = 15_000) {
  return runJsonRpcLineProcess(binary, ["app-server"], {
    provider: "codex",
    env: clientEnvironment(env, ["CODEX_HOME"]),
    timeoutMs,
    timeoutMessage: "Codex app-server timed out.",
    startMessages: [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "ai-usage-dashboard", version: HUB_VERSION } },
      },
    ],
    onLine(line, { send, finish }) {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply?.id !== 1 && reply?.id !== 2) return;
      if (reply.error || !reply.result) {
        const said = sanitizeErrorText(reply.error?.message ?? reply.error, 160);
        finish(Object.assign(new Error(said || "Codex app-server could not return rate limits."), {
          signIn: /log.?in|sign.?in|auth|401/i.test(said),
        }));
      } else if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      } else {
        finish(null, reply.result);
      }
    },
    onExit({ complaint }) {
      const said = sanitizeErrorText(complaint, 160);
      return new Error(
        said ? `Codex app-server exited before answering: ${said}` : "Codex app-server exited before answering.",
      );
    },
  });
}

// Reshapes the app-server answer into the payload the usage endpoint returns,
// so both routes share one normalizer.
export function usagePayloadFromRateLimits(result) {
  const limits = result?.rateLimits ?? {};
  const window = (entry) => {
    if (!entry || typeof entry !== "object") return null;
    const minutes = numberOrNull(entry.windowDurationMins);
    return {
      limit_window_seconds: minutes !== null ? minutes * 60 : null,
      used_percent: entry.usedPercent,
      reset_at: entry.resetsAt,
    };
  };
  return {
    plan_type: limits.planType ?? null,
    rate_limit: {
      primary_window: window(limits.primary),
      secondary_window: window(limits.secondary),
    },
    credits: { balance: limits.credits?.balance ?? null },
  };
}
