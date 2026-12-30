// The process scan-child.mjs starts: reads the logs it is asked about,
// answers with the token estimates, and ends when the collector lets go of
// it. It asks no vendor anything and opens no port.
import { discoveredCodex } from "./accounts.mjs";
import { estimateClaudeSessionLogTokenEstimates } from "./claude-session-log.mjs";
import { claimCodexRollouts } from "./codex-profiles.mjs";
import { estimateLocalCliTokenEstimates } from "./local-token-logs.mjs";
import { estimateCodexSessionLogTokenEstimates } from "./session-log-estimate.mjs";

// The collector's own log: a closed pipe must not end a scan half way.
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.("error", () => {});
}

const waiting = new Map();
const send = (message) => {
  if (process.connected) process.send(message, () => {});
};

// Each answer carries unsavedBytes: how much of what was read is in no disk
// cache, and so would be parsed again by the process after this one. Past
// stopAbove the scan gives up (stopped), and the collector reads the logs.
const told = (estimates, { unsavedBytes, stopped }) => ({ estimates, unsavedBytes, ...(stopped ? { stopped } : {}) });

async function local(providerId, env, { options, stopAbove }) {
  const report = { stopAbove };
  return told(await estimateLocalCliTokenEstimates(providerId, env, { ...options, report }), report);
}

const scans = {
  async claude(env, { now, stopAbove }) {
    const report = { stopAbove };
    return told(await estimateClaudeSessionLogTokenEstimates(env, now, null, report), report);
  },
  kimi: (env, payload) => local("kimi", env, payload),
  antigravity: (env, payload) => local("antigravity", env, payload),
  async codex(env, { now, quota: wanted, discovered, claims, stopAbove }, id) {
    if (discovered) env[discoveredCodex] = true;
    // Which sessions an earlier profile has counted is known to the
    // collector alone. It is told what was found here and names what is left.
    if (claims) {
      env[claimCodexRollouts] = async (paths) => {
        const { promise, resolve, reject } = Promise.withResolvers();
        waiting.set(id, { resolve, reject });
        send({ id, event: "claim", ask: true, value: [...paths.keys()] });
        const left = new Set(await promise);
        for (const rollout of [...paths.keys()]) if (!left.has(rollout)) paths.delete(rollout);
      };
    }
    const quota = wanted ? {} : null;
    if (wanted?.preview) quota.onReading = (reading) => send({ id, event: "reading", value: reading });
    const report = { stopAbove };
    const estimates = await estimateCodexSessionLogTokenEstimates(env, now, quota, null, report);
    return { ...told(estimates, report), latest: quota?.latest };
  },
};

process.on("message", (message) => {
  if (Object.hasOwn(message, "answer")) {
    const asked = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.failed) asked?.reject(new Error("The collector could not say which sessions are counted."));
    else asked?.resolve(message.answer);
    return;
  }
  const { id, kind, env, payload } = message;
  Promise.resolve()
    .then(() => scans[kind](env, payload, id))
    .then(
      (result) => send({ id, result }),
      (error) => send({ id, error: String(error?.message || "The logs could not be read.") }),
    );
});

// The collector is gone, or has what it asked for.
process.on("disconnect", () => process.exit(0));
if (process.connected) send({ ready: true });
else process.exit(0);
