import { execFile } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { clampPercent, clientEnvironment, providerError, toIsoTime } from "../shared.mjs";

const ANTIGRAVITY = {
  id: "antigravity", name: "Antigravity", shortName: "AG", accent: "#94b9ff",
  authMessage: "Open agy to finish signing in before the next refresh.",
};
const SOURCE = "Antigravity CLI quota";

// [pattern, id, label, short name for the card, brand whose colour the group takes]
// The second group is named after what it holds today: the CLI still calls it
// "Claude and GPT models" but lists only Claude models in it.
const GROUPS = [
  [/^gemini/i, "gemini", "Gemini models", "Gemini", null],
  [/claude and gpt/i, "3p", "Claude and GPT models", "Claude", "claude"],
];
const SPANS = [
  [/weekly/i, "weekly", "Weekly", 604_800],
  [/five hour/i, "5h", "5 hours", 18_000],
];

// `agy usage` is the CLI's own quota command. It signs in and renews by
// itself and prints one tab-separated line per limit:
//   Gemini Models<TAB>Weekly Limit Remaining<TAB>100%<TAB>2026-12-23T04:40:00Z
// The reset column is empty while a limit has not been touched.
function parseLimit(line) {
  const [groupName, limitName, remainingText, resetText] = line.split("\t").map((cell) => cell.trim());
  const span = SPANS.find(([pattern]) => pattern.test(limitName ?? ""));
  const remaining = /^\d+(\.\d+)?%$/.test(remainingText ?? "") ? Number.parseFloat(remainingText) : NaN;
  if (!groupName || !span || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return null;

  const known = GROUPS.find(([pattern]) => pattern.test(groupName));
  const groupId = known?.[1] ?? groupName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (!groupId) return null;
  return {
    id: `${groupId}_${span[1]}`,
    label: `${known?.[2] ?? groupName} · ${span[2]}`,
    durationSeconds: span[3],
    resetsAt: toIsoTime(resetText || null),
    usedPercent: clampPercent(100 - remaining),
    used: null, limit: null, remaining: null,
    // Each group is an allowance of its own: see collector/gauge.mjs.
    group: known?.[3] ?? groupName,
    groupBrand: known?.[4] ?? null,
    groupRank: known ? GROUPS.indexOf(known) : GROUPS.length,
  };
}

export function normalizeAntigravityUsage(output, updatedAt = new Date().toISOString()) {
  const windows = String(output ?? "").split(/\r?\n/)
    .map(parseLimit)
    .filter(Boolean)
    // The dashboards headline the last window, so weekly limits go after the
    // 5-hour ones and the tightest weekly limit goes last.
    .sort((left, right) => left.durationSeconds - right.durationSeconds || left.usedPercent - right.usedPercent);
  if (!windows.length) throw new Error("agy usage did not report any quota limits.");
  return {
    id: ANTIGRAVITY.id, name: ANTIGRAVITY.name, shortName: ANTIGRAVITY.shortName,
    accent: ANTIGRAVITY.accent, source: SOURCE, sourceKind: "cli", host: hostname(),
    state: "ready", plan: null, updatedAt, windows,
    balance: null,
    message: windows.some((window) => !window.resetsAt)
      ? "Fully available windows can have no active reset yet."
      : null,
    tokenUsage: null,
  };
}

function runUsage(binary, env) {
  return new Promise((resolve, reject) => {
    execFile(binary, ["usage"], {
      cwd: tmpdir(),
      env: clientEnvironment(env),
      timeout: 25_000, maxBuffer: 65_536,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      // Keep what the CLI said: it is the only clue to why a reading failed.
      const said = `${stderr || stdout || ""}`.trim().split("\n")[0].slice(0, 160);
      reject(Object.assign(new Error(said || error.message), {
        signIn: /sign.?in|log.?in|auth|onboard/i.test(said),
      }));
    });
  });
}

export async function collectAntigravityUsage(env = process.env) {
  const updatedAt = new Date().toISOString();
  const binary = env.USAGE_HUB_AGY_BIN?.trim();
  if (!binary) {
    return {
      ...providerError(ANTIGRAVITY, new Error("Antigravity is not configured."), SOURCE, updatedAt),
      state: "needs_configuration",
      retryable: false,
    };
  }
  try {
    // `agy usage` does not say which Google AI plan the account is on.
    const plan = env.USAGE_HUB_ANTIGRAVITY_PLAN?.trim().slice(0, 40) || null;
    return { ...normalizeAntigravityUsage(await runUsage(binary, env), updatedAt), plan };
  } catch (error) {
    const failure = error?.signIn
      ? Object.assign(new Error("agy sign-in is incomplete."), { status: 401 })
      : new Error(`agy usage failed: ${error?.message || "no output"}`);
    return providerError(ANTIGRAVITY, failure, SOURCE, updatedAt);
  }
}
