import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { networkPolicy } from "./network-policy.mjs";
import { killTool, TOOL_PROCESS } from "./shared.mjs";

const profileKeys = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", grok: "GROK_HOME" };
const running = new Map();
let stopping = false;

// A provider can update its own sign-in during a read. Different account
// labels, symlinks and wrapper scripts can still point at a single profile.
// Serialize access there, but share results only for identical invocations:
// CLI keychains may distinguish even different spellings of the same path.
export async function runJsonRpcLineProcess(binary, args, options) {
  const { provider, env } = options;
  let key = Symbol();
  let invocation;
  if (Object.hasOwn(profileKeys, provider)) {
    const configured = env[profileKeys[provider]];
    const path = resolve(tmpdir(), configured || resolve(env.HOME, "." + provider));
    const folder = await realpath(path).catch(() => path);
    key = JSON.stringify([provider, folder]);
    invocation = JSON.stringify([binary, args, env.HOME, configured]);
  }
  for (;;) {
    if (stopping || !networkPolicy().vendors) throw new DOMException("Aborted", "AbortError");
    const previous = running.get(key);
    if (!previous) break;
    if (previous.invocation === invocation) return previous.done;
    await previous.done.catch(() => {});
  }
  const job = { invocation };
  job.done = runTool(binary, args, options, job).finally(() => running.delete(key));
  running.set(key, job);
  return job.done;
}

// The collector retains its lock through shutdown. Close input so the CLI
// gets a chance to finish its writes before a replacement collector starts.
export function stopProviderTools() {
  stopping = true;
  return Promise.allSettled([...running.values()].map(job => {
    job.stop?.();
    return job.done;
  }));
}

function runTool(
  binary,
  args,
  {
    env,
    timeoutMs = 15_000,
    maxStdoutBytes = 1024 * 1024,
    maxLineBytes = 512 * 1024,
    maxStderrBytes = 4_096,
    timeoutMessage = "CLI request timed out.",
    startMessages = [],
    onLine,
    onExit,
  },
  job,
) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: tmpdir(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...TOOL_PROCESS,
    });
    let settled = false;
    let closed = false;
    let answer;
    let failure;
    let escalation;
    let complaint = "";
    let totalStdoutBytes = 0;
    let buffer = "";

    // A valid reply is not the end of the process. Send EOF and keep
    // draining the pipes until close. Only unresponsive tools need signals.
    function finish(error, result) {
      if (settled) return;
      settled = true;
      failure = error;
      answer = result;
      clearTimeout(timeout);
      if (closed || !child.pid) return;
      child.stdin.end();
      escalation = setTimeout(() => {
        killTool(child, "SIGTERM");
        escalation = setTimeout(() => killTool(child), 250);
      }, 1_200);
    }
    job.stop = () => finish(new DOMException("Aborted", "AbortError"));

    function send(message) {
      if (settled || child.stdin.destroyed) return;
      try {
        child.stdin.write(
          `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
        );
      } catch {
        // Ignored: spawn error or close will report the real exit reason.
      }
    }

    const timeout = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs);

    child.stderr.setEncoding("utf8").on("data", (text) => {
      if (complaint.length < maxStderrBytes) {
        complaint += text.slice(0, maxStderrBytes - complaint.length);
      }
    });

    function deliverLine(rawLine) {
      const line = rawLine.replace(/^\uFEFF/, "").replace(/\r$/, "");
      if (line) onLine(line, { send, finish });
    }

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (settled) return;
      totalStdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (totalStdoutBytes > maxStdoutBytes) {
        finish(new Error("CLI produced more output than expected."));
        return;
      }
      const pieces = (buffer + chunk).split("\n");
      buffer = pieces.pop();
      for (const piece of pieces) {
        if (settled) return;
        if (Buffer.byteLength(piece, "utf8") > maxLineBytes) {
          finish(new Error("CLI produced more output than expected."));
          return;
        }
        deliverLine(piece);
      }
      if (!settled && Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
        finish(new Error("CLI produced more output than expected."));
      }
    });

    child.on("error", finish);
    // Let spawn error (e.g. ENOENT) or close (with stderr complaint) report the
    // real reason instead of racing with an immediate stdin EPIPE.
    child.stdin.on("error", () => {});
    child.on("close", (code, signal) => {
      closed = true;
      clearTimeout(escalation);
      if (!settled && buffer) deliverLine(buffer);
      if (!settled) finish(onExit({ code, signal, complaint }));
      if (failure) reject(failure);
      else resolve(answer);
    });

    for (const message of startMessages) send(message);
  });
}
