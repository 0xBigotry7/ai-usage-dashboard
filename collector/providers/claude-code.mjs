import { existsSync } from "node:fs";
import { hostname } from "node:os";
import {
  claudeCliUsageEnabled,
  claudeSignInDir,
  getClaudeCliUsage,
} from "../claude-cli-usage.mjs";
import {
  claudeAccountFile,
  claudeOAuthUsageEnabled,
  getClaudeOAuthUsage,
  planLabelFromSubscription,
  readClaudePlanName,
} from "../claude-oauth-usage.mjs";
import { claudeLimitsFile, readClaudeQuota } from "../claude-quota.mjs";
import { readClaudeSavedUsage } from "../claude-saved-usage.mjs";
import {
  claudeProjectsDir,
  estimateClaudeSessionLogTokenEstimates,
} from "../claude-session-log.mjs";
import { ASKED_TO_WAIT, NOT_ON_THIS_ACCOUNT, SERVER_ANSWERED } from "../shared.mjs";
import { RETRY_AFTER_MS, sanitizeErrorText } from "../provider-refresh.mjs";

const CLAUDE = {
  id: "claude",
  name: "Claude Code",
  shortName: "CL",
  accent: "#D97757",
};

// Keep the matching account's optional Fable window through in-memory
// refreshes and spreads, without adding any model detail to Claude's JSON.
const FABLE_READING = Symbol("fable");

const FABLE = {
  id: "claude-fable",
  name: "Claude Fable",
  shortName: "CF",
  accent: "#D97757",
};

const LOGS_SOURCE = "Local Claude Code session logs";
const ENDPOINT_SOURCE = "Claude usage endpoint";
const CLI_SOURCE = "Claude Code CLI";
const STATUS_LINE_SOURCE = "Claude Code status line";
const SAVED_SOURCE = "Usage saved by Claude Code";

function baseProvider(identity, plan) {
  return {
    id: identity.id,
    name: identity.name,
    shortName: identity.shortName,
    accent: identity.accent,
    plan,
    host: hostname(),
    windows: [],
    balance: null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

// Whether either route to the account's plan usage is switched on.
export function claudeAccountUsageEnabled(env = process.env) {
  return claudeCliUsageEnabled(env) || claudeOAuthUsageEnabled(env);
}

// One route per configuration, never a mix: with the executable set, Claude
// Code fetches its own usage; otherwise the stored-token route applies when
// it has been opted into. Mixing them could show two accounts as one.
function getAccountUsage(env) {
  return claudeCliUsageEnabled(env) ? getClaudeCliUsage(env) : getClaudeOAuthUsage(env);
}

function accountSource(usage) {
  return usage?.route === "cli"
    ? { source: CLI_SOURCE, sourceKind: "cli" }
    : { source: ENDPOINT_SOURCE, sourceKind: "oauth_usage" };
}

// The plan name is recorded with the sign-in that the usage comes from.
export async function claudePlanName(env, oauth) {
  const signInDir = claudeCliUsageEnabled(env) ? claudeSignInDir(env) : null;
  const accountEnv = signInDir ? { ...env, CLAUDE_CONFIG_DIR: signInDir } : env;
  return (await readClaudePlanName(accountEnv)) ?? planLabelFromSubscription(oauth?.subscriptionType);
}

// A lapsed or missing sign-in is not a fault that a quick retry can clear, so
// only network and server trouble is marked retryable. An HTTP status is the
// endpoint's own answer, which the refresh clock never puts down to sleep.
function oauthFailure(oauth) {
  const signIn = ["http_401", "http_403", "signed_out"].includes(oauth.reason);
  const unconfigured = ["expired", "no_credentials", "no_plan_usage", "not_a_program"].includes(oauth.reason);
  return {
    state: unconfigured ? "needs_configuration" : signIn ? "auth_error" : "error",
    message: oauth.message,
    retryable: !signIn && !unconfigured,
    [SERVER_ANSWERED]: oauth.reason.startsWith("http_"),
    [ASKED_TO_WAIT]: oauth.reason === "http_429",
    ...(oauth.retryAfterMs != null ? { [RETRY_AFTER_MS]: oauth.retryAfterMs } : {}),
  };
}

// Picks the subscription reading to show and records when it was taken. The
// account endpoint wins when it answers; the status-line snapshot only moves
// while a terminal session is open, so it is the fallback. `readAt` becomes
// the card's `updatedAt`, which is what the dashboards use to mark a reading
// as stale, so it must be the time of the reading and never the time of the
// poll.
function subscriptionQuota(oauth, snapshot) {
  if (oauth?.ok && oauth.windows.length > 0) {
    return {
      windows: oauth.windows,
      readAt: oauth.fetchedAt,
      ...accountSource(oauth),
      note: null,
    };
  }
  const unavailable = oauth && !oauth.ok ? oauth.message : null;
  if (snapshot) {
    return {
      windows: snapshot.windows,
      readAt: snapshot.capturedAt,
      source: STATUS_LINE_SOURCE,
      sourceKind: "status_line",
      note: unavailable && `${unavailable} Showing the last status-line reading.`,
    };
  }
  return { windows: [], readAt: null, source: null, sourceKind: "session_logs", note: unavailable };
}

// From the file the user chose or the one "Keep it current" fills, whichever
// is newer. `ownFolder` is false for an account whose Claude folder is not
// known: what the default one handed over is not its own.
export async function readClaudeStatusLine(env, now = Date.now(), ownFolder = true) {
  const paths = [env.USAGE_HUB_CLAUDE_QUOTA_FILE?.trim(), ownFolder && await claudeLimitsFile(env).catch(() => null)];
  const [snapshot] = (await Promise.all(paths.map(path => readClaudeQuota(path, now)))).filter(Boolean)
    .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
  if (!snapshot) return null;
  return {
    ...baseProvider(CLAUDE, null),
    state: "ready",
    updatedAt: snapshot.capturedAt,
    windows: snapshot.windows,
    source: STATUS_LINE_SOURCE,
    sourceKind: "status_line",
    message: null,
  };
}

// Whether Claude Code has been used here at all: its logs or its own file.
export function claudeFound(env = process.env) {
  return existsSync(claudeProjectsDir(env)) || existsSync(claudeAccountFile(env));
}

// Everything about the plan that is already on this disk: what the status
// line handed over and what Claude Code saved for itself. The newer one is
// shown. Neither is mixed into the other, as they can be hours apart.
export async function readClaudeLocal(env, now = Date.now()) {
  const [line, saved] = await Promise.all([readClaudeStatusLine(env, now), readClaudeSavedUsage(env, now)]);
  if (!saved) return line;
  const own = {
    ...baseProvider(CLAUDE, null),
    state: "ready",
    updatedAt: saved.fetchedAt,
    windows: saved.windows,
    source: SAVED_SOURCE,
    sourceKind: "local_cache",
    message: null,
  };
  const card = !saved.windows.length || (line && Date.parse(line.updatedAt) >= Date.parse(saved.fetchedAt)) ? line : own;
  if (!card) return null;
  const fable = saved.scoped.length
    ? fableUsage({ ok: true, ...saved }, null, { source: SAVED_SOURCE, sourceKind: "local_cache" }) : null;
  return fable?.state === "ready" ? { ...card, [FABLE_READING]: fable } : card;
}

export async function collectClaudeCodeUsage(env = process.env) {
  const quotaPath = env.USAGE_HUB_CLAUDE_QUOTA_FILE?.trim();
  const [oauth, snapshot] = await Promise.all([
    getAccountUsage(env),
    readClaudeQuota(quotaPath),
  ]);
  const quota = subscriptionQuota(oauth, snapshot);
  const hasQuota = quota.windows.length > 0;
  const hasLogs = existsSync(claudeProjectsDir(env));
  const provider = {
    ...baseProvider(CLAUDE, await claudePlanName(env, oauth)),
    source: !quota.source
      ? LOGS_SOURCE
      : hasLogs ? `${quota.source} and local logs` : quota.source,
    sourceKind: quota.sourceKind,
    updatedAt: quota.readAt ?? new Date().toISOString(),
    windows: quota.windows,
  };
  if (oauth?.ok) {
    const fable = fableUsage(oauth, provider.plan);
    if (fable.state === "ready") provider[FABLE_READING] = fable;
  }
  const waiting = !hasQuota && quotaPath
    ? "Waiting for subscription quota from a signed-in Claude Code session with the Usage Dashboard status line."
    : null;

  if (!hasLogs && !hasQuota) {
    const failure = oauth && !oauth.ok ? oauthFailure(oauth) : null;
    return {
      ...provider,
      state: failure?.state ?? "needs_configuration",
      [SERVER_ANSWERED]: Boolean(failure?.[SERVER_ANSWERED]),
      [ASKED_TO_WAIT]: Boolean(failure?.[ASKED_TO_WAIT]),
      ...(failure?.[RETRY_AFTER_MS] != null ? { [RETRY_AFTER_MS]: failure[RETRY_AFTER_MS] } : {}),
      message:
        quota.note ??
        waiting ??
        "Claude Code session logs not found on this machine. Run Claude Code once to create them, or set CLAUDE_CONFIG_DIR if its data directory is elsewhere.",
    };
  }

  try {
    const estimates = hasLogs ? await estimateClaudeSessionLogTokenEstimates(env) : [];
    // When plan usage is switched on but cannot be read, the card says so
    // instead of showing "Live" over local token counts alone. The token
    // totals still travel with it.
    const missing = !hasQuota && oauth && !oauth.ok ? oauthFailure(oauth) : null;
    return {
      ...provider,
      state: missing?.state ?? "ready",
      ...(missing
        ? {
            retryable: missing.retryable,
            [SERVER_ANSWERED]: missing[SERVER_ANSWERED],
            [ASKED_TO_WAIT]: missing[ASKED_TO_WAIT],
            ...(missing[RETRY_AFTER_MS] != null ? { [RETRY_AFTER_MS]: missing[RETRY_AFTER_MS] } : {}),
          }
        : {}),
      message: quota.note ?? waiting ?? (
        !hasQuota && estimates.length === 0
          ? "No Claude Code token usage recorded on this machine in the last 7 days."
          : null
      ),
      tokenUsage:
        estimates.find((estimate) => estimate.periodId === "today") ||
        estimates[0] ||
        null,
      tokenEstimates: estimates,
    };
  } catch (error) {
    console.warn(
      `Claude Code session-log token estimate failed: ${sanitizeErrorText(error?.message) || "unknown error"}`,
    );
    return {
      ...provider,
      state: hasQuota ? "ready" : "error",
      source: quota.source ?? provider.source,
      message: [
        quota.note,
        "Could not read the Claude Code session logs on this machine.",
      ].filter(Boolean).join(" "),
      retryable: true,
    };
  }
}

// Fable has its own weekly allowance inside the plan; it is reported only by
// the account's plan usage, never by the status line.
export function fableFromClaude(card) {
  const fable = card[FABLE_READING];
  return fable ? [{ ...fable, plan: fable.plan ?? card.plan ?? null, ...(card.passive ? { passive: true } : {}) }] : [];
}

export async function collectClaudeFableUsage(env = process.env) {
  const oauth = await getAccountUsage(env);
  return fableUsage(oauth, await claudePlanName(env, oauth));
}

function fableUsage(oauth, plan, origin = accountSource(oauth)) {
  const base = {
    ...baseProvider(FABLE, plan),
    ...origin,
    updatedAt: oauth?.fetchedAt ?? new Date().toISOString(),
  };
  if (!oauth) {
    return {
      ...base,
      state: "needs_configuration",
      message: "Set USAGE_HUB_CLAUDE_BIN to the claude executable to read per-model Claude limits.",
    };
  }
  if (!oauth.ok) return { ...base, ...oauthFailure(oauth) };
  const fable = oauth.scoped.find((entry) => /fable/i.test(entry.model));
  if (!fable) {
    return {
      ...base,
      state: "needs_configuration",
      message: "This Claude account reports no separate Fable weekly limit.",
      [NOT_ON_THIS_ACCOUNT]: true,
    };
  }
  return {
    ...base,
    state: "ready",
    windows: [fable.window],
    message: "Separate weekly allowance for Fable inside the plan; not added to the Claude total.",
  };
}
