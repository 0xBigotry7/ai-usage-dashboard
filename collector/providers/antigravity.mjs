import { spawn } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { wasDiscovered } from "../discovery.mjs";
import {
  agyEnvironment,
  cardWithoutLimits,
  clampPercent,
  EMPTY_LOCAL_READING,
  killTool,
  LOOK_LESS_OFTEN,
  notAProgram,
  providerError,
  toIsoTime,
  TOOL_PROCESS,
} from "../shared.mjs";
import { sanitizeErrorText, stripTerminalStyling } from "../provider-refresh.mjs";
import {
  estimateAntigravitySessionLogTokenEstimates,
  preferredLocalTokenUsage,
} from "../local-token-logs.mjs";

const ANTIGRAVITY = {
  id: "antigravity", name: "Antigravity", shortName: "AG", accent: "#94b9ff",
  authMessage: "Open agy to finish signing in before the next refresh.",
};
const SOURCE = "Antigravity CLI quota";
// For an agy that was found, not chosen: signed out, it is nothing to repair.
const SIGN_IN = "Open agy once and sign in, and the remaining quota appears here.";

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
  const [rawGroupName, limitName, remainingText, resetText] = line.split("\t").map((cell) => cell.trim());
  const groupName = rawGroupName?.slice(0, 80);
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

// Lines of the table that were not understood, each reported once: a limit
// that goes missing from the card must leave a trace of why.
const reportedLines = new Set();

function parseLine(line) {
  const limit = parseLimit(line);
  if (!limit && line.trim() && !reportedLines.has(line) && reportedLines.size < 50) {
    reportedLines.add(line);
    console.warn(`agy usage printed a line that was not understood: ${sanitizeErrorText(line, 160)}`);
  }
  return limit;
}

export function normalizeAntigravityUsage(output, updatedAt = new Date().toISOString()) {
  const parsed = stripTerminalStyling(String(output ?? "")).split("\n")
    .map(parseLine)
    .filter(Boolean);
  const windows = [
    ...new Map(parsed.map((window) => [window.id, window])).values(),
  ]
    // The dashboards headline the last window, so weekly limits go after the
    // 5-hour ones and the tightest weekly limit goes last.
    .sort((left, right) => left.durationSeconds - right.durationSeconds || left.usedPercent - right.usedPercent);
  if (!windows.length) throw new Error("agy usage did not report any quota limits.");
  return {
    id: ANTIGRAVITY.id, name: ANTIGRAVITY.name, shortName: ANTIGRAVITY.shortName,
    accent: ANTIGRAVITY.accent, source: SOURCE, sourceKind: "cli", host: hostname(),
    state: "ready", plan: null, updatedAt, windows,
    balance: null,
    message: windows.some((window) => !window.resetsAt && window.usedPercent === 0)
      ? "Fully available windows can have no active reset yet."
      : null,
    tokenUsage: null,
  };
}

// How the CLI says that nobody is signed in. Whole phrases: single words such
// as "auth" are also in "certificate signed by unknown authority".
const NOT_SIGNED_IN =
  /\bnot (signed|logged) in\b|\b(sign|log)[- ]?in (is )?required\b|\bplease (sign|log) in\b|\bunauthenticated\b|\bfinish onboarding\b/i;

const TIME_LIMIT_MS = 25_000;
// Far more than the table of limits can be.
const OUTPUT_LIMIT = 65_536;

function runUsage(binary, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["usage"], {
      cwd: tmpdir(),
      env: agyEnvironment(env),
      stdio: ["ignore", "pipe", "pipe"],
      ...TOOL_PROCESS,
    });
    const said = { stdout: "", stderr: "" };
    let settled = false;

    function finish(error, output) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(output);
    }

    const fail = (reason) => finish(new Error(`agy usage failed: ${reason}`));
    // Answered here and not when the tool is seen to end: a process of its
    // own that it left holding the output would keep that from ever coming.
    function stop(reason) {
      if (child.pid) killTool(child);
      child.stdout.destroy();
      child.stderr.destroy();
      fail(reason);
    }
    const timeout = setTimeout(stop, TIME_LIMIT_MS, `no answer within ${TIME_LIMIT_MS / 1000} seconds`);
    for (const stream of ["stdout", "stderr"]) {
      child[stream].setEncoding("utf8").on("data", (text) => {
        if (settled) return;
        said[stream] += text;
        if (said[stream].length > OUTPUT_LIMIT) stop("more output than a list of limits");
      });
    }
    // With its code: a path that is no program is told apart by it.
    child.on("error", (error) => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish(Object.assign(new Error(`agy usage failed: ${sanitizeErrorText(error.message)}`), error));
    });
    child.on("close", (code, signal) => {
      const cleanStderr = stripTerminalStyling(said.stderr);
      const cleanStdout = stripTerminalStyling(said.stdout);
      // The CLI can ask for a sign-in and still exit with 0.
      if (NOT_SIGNED_IN.test(cleanStderr) || NOT_SIGNED_IN.test(cleanStdout)) {
        return finish(Object.assign(new Error("agy sign-in is incomplete."), { status: 401 }));
      }
      if (code === 0) return finish(null, said.stdout);
      // Keep what the CLI said: it is the only clue to why a reading failed.
      fail(sanitizeErrorText(said.stderr || said.stdout, 160) ||
        (signal ? `ended by ${signal}` : `exit code ${code}`));
    });
  });
}

// Only the user can mend the setting, so this is not retried.
function needsSetup(message, updatedAt) {
  return {
    ...providerError(ANTIGRAVITY, new Error(message), SOURCE, updatedAt),
    state: "needs_configuration",
    retryable: false,
  };
}

// Only the default local CLI account owns ~/.gemini/antigravity-cli/conversations.
// Remote snapshots, saved quota files, and extra accounts must never claim these logs.
function isDefaultLocalCliAccount(provider, env) {
  if (!provider || provider.sourceKind !== "cli") return false;
  if (
    provider.accountKey ||
    provider.accountSlot === "remote" ||
    String(provider.id || "").includes("--")
  ) {
    return false;
  }
  if (env?.USAGE_HUB_ANTIGRAVITY_ACCOUNT?.trim() || env?.USAGE_HUB_ACCOUNT_KEY?.trim()) {
    return false;
  }
  return true;
}

export async function withAntigravityLocalTokens(
  provider,
  env = process.env,
  { now = Date.now() } = {},
) {
  if (!isDefaultLocalCliAccount(provider, env)) {
    return {
      ...provider,
      tokenUsage: provider.tokenUsage ?? null,
      tokenEstimates: Array.isArray(provider.tokenEstimates) ? provider.tokenEstimates : [],
    };
  }
  let logEstimates = [];
  try {
    logEstimates = await estimateAntigravitySessionLogTokenEstimates(env, {
      now,
      windows: provider.windows,
    });
  } catch (error) {
    console.warn(
      `Antigravity session-log token estimate failed: ${sanitizeErrorText(error?.message) || "unknown error"}`,
    );
  }
  return {
    ...provider,
    tokenUsage: preferredLocalTokenUsage(logEstimates),
    tokenEstimates: logEstimates,
  };
}

export async function collectAntigravityUsage(env = process.env) {
  const updatedAt = new Date().toISOString();
  const binary = env.USAGE_HUB_AGY_BIN?.trim();
  if (!binary) return needsSetup("Antigravity is not configured.", updatedAt);
  try {
    // `agy usage` does not say which Google AI plan the account is on.
    const plan = env.USAGE_HUB_ANTIGRAVITY_PLAN?.trim().slice(0, 40) || null;
    const provider = { ...normalizeAntigravityUsage(await runUsage(binary, env), updatedAt), plan };
    return await withAntigravityLocalTokens(provider, env);
  } catch (error) {
    const wrongPath = notAProgram(error, "USAGE_HUB_AGY_BIN");
    if (wrongPath) return needsSetup(wrongPath, updatedAt);
    // What was used on this computer is known, whatever became of the question.
    const failed = await withAntigravityLocalTokens(
      { ...providerError(ANTIGRAVITY, error, SOURCE, updatedAt), sourceKind: "cli" }, env);
    if (failed.state !== "auth_error" || !wasDiscovered(env, "USAGE_HUB_AGY_BIN")) return failed;
    return {
      ...cardWithoutLimits(ANTIGRAVITY, { ...failed, message: SIGN_IN }),
      [EMPTY_LOCAL_READING]: failed.tokenEstimates.length === 0,
      [LOOK_LESS_OFTEN]: true,
    };
  }
}
