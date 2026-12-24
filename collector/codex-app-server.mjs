import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { clientEnvironment, HUB_VERSION, killTool, TOOL_PROCESS } from "./shared.mjs";

// Asks the Codex CLI for the account's rate limits over its app-server
// protocol (JSON-RPC, one message per line on stdio). The CLI owns the
// sign-in and renews it, so this keeps working after the access token in
// auth.json has expired, and the collector never handles a token.
export function readCodexRateLimits(binary, env = process.env, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["app-server"], {
      cwd: tmpdir(),
      env: clientEnvironment(env, ["CODEX_HOME"]),
      stdio: ["pipe", "pipe", "ignore"],
      ...TOOL_PROCESS,
    });
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => finish(new Error("Codex app-server timed out.")), timeoutMs);
    let settled = false;

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.destroy();
      killTool(child);
      if (error) reject(error);
      else resolve(result);
    }

    function send(message) {
      child.stdin.write(JSON.stringify(message) + "\n");
    }

    child.on("error", finish);
    child.stdin.on("error", () => finish(new Error("Codex app-server stopped before answering.")));
    child.on("close", () => finish(new Error("Codex app-server exited before answering.")));
    lines.on("line", (line) => {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply?.id !== 1 && reply?.id !== 2) return;
      if (reply.error || !reply.result) {
        const said = String(reply.error?.message ?? "").slice(0, 160);
        finish(Object.assign(new Error(said || "Codex app-server could not return rate limits."), {
          signIn: /log.?in|sign.?in|auth|401/i.test(said),
        }));
      } else if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      } else {
        finish(null, reply.result);
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "ai-usage-dashboard", version: HUB_VERSION } },
    });
  });
}

// Reshapes the app-server answer into the payload the usage endpoint returns,
// so both routes share one normalizer.
export function usagePayloadFromRateLimits(result) {
  const limits = result?.rateLimits ?? {};
  const window = (entry) => entry && {
    limit_window_seconds: Number(entry.windowDurationMins) * 60,
    used_percent: entry.usedPercent,
    reset_at: entry.resetsAt,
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
