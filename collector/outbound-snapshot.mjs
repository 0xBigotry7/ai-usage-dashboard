import { homedir, hostname } from "node:os";
import { canPublish, publishedName } from "./account-cards.mjs";

// What a message can quote from this Mac and must not leave it: a path ("spawn /Users/…/claude
// ENOENT"), which usually starts with someone's login name, or the address a
// command line says it is signed in with. "/api/v1/key" and the like stay.
const LOCAL_PATH =
  /(?:file:\/\/|(?<![\w./~-]))(?:~[\\/]|\/(?:Users|home|root|private|var|tmp|opt|usr|mnt|Volumes|Applications|Library|System|etc|run|srv)\/)[^\s"'`,;:)\]}]*|(?:file:\/\/\/?)?(?<![\w.-])[A-Za-z]:[\\/][^\s"'`,;)\]}]*|\\\\[A-Za-z0-9._-]+\\[^\s"'`,;)\]}]+/g;
const ADDRESS = /[^\s"'<>()[\]{}=:/,;]+@[^\s"'<>()[\]{}=:/,;]+\.[A-Za-z]{2,}/g;
// A vendor's command line can quote the key or token it was given when it
// says why it failed. Only shapes that are certainly one: a rule for any long
// run of letters and digits would also take model names and ids.
const URL_CREDENTIALS = /(https?:\/\/)[^\s/@"'<>]+:[^\s/@"'<>]+@/gi;
const URL_QUERY_SECRET = /([?&](?:api_?key|access_?token|auth_?token|token|key|secret)=)[^&\s"'<>]+/gi;
const AUTH_HEADER = /(\bAuthorization:\s*)(?:Bearer|Basic|Token)\s+[\w.~+/=-]{8,}/gi;
const BEARER_TOKEN = /\bbearer\s+[\w.~+/=-]{8,}/gi;
const CREDENTIAL =
  /\b(?:sk-|xai-|gh[pousr]_|github_pat_)[\w-]{8,}|\bAIza[0-9A-Za-z_-]{20,}|\bya29\.[0-9A-Za-z._-]{16,}|\b1\/\/[\w-]{16,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const MDNS_HOST = /(?<![\w.-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+local\b/gi;

// Structural enum/identifier/timestamp fields that never hold free-text error
// messages and should not have a local hostname substituted into them.
const STRUCTURAL_KEYS = new Set([
  "id", "windowId", "state", "accent", "billing", "sourceKind",
  "updatedAt", "resetsAt", "resetDate", "generatedAt", "startedAt",
  "version", "unit", "basis", "periodId", "scope", "shortName",
]);

// Generic or provider-colliding hostnames that would corrupt card text if
// scrubbed globally across free-text fields.
const PROVIDER_WORDS = new Set([
  "localhost", "codex", "claude", "kimi", "grok", "muse",
  "deepseek", "openrouter", "antigravity", "opencode-go", "openai-api", "github-copilot",
]);

function escapeRegex(value) {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function redactHost(text, host) {
  if (typeof host !== "string") return text;
  const trimmed = host.trim();
  if (trimmed.length < 4 || PROVIDER_WORDS.has(trimmed.toLowerCase())) return text;
  const variants = [trimmed];
  if (trimmed.toLowerCase().endsWith(".local")) {
    const short = trimmed.slice(0, -".local".length);
    if (short.length >= 4 && !PROVIDER_WORDS.has(short.toLowerCase())) variants.push(short);
  }
  let result = text;
  for (const name of variants) {
    const pattern = new RegExp(`(?<![\\w.-])${escapeRegex(name)}(?![\\w.-])`, "gi");
    result = result.replace(pattern, "[host]");
  }
  return result;
}

// The home folder goes first, by its own name: with a space in it, nothing in
// the text would say where the path ends.
export function withoutLocalDetails(text, home = homedir(), host = "") {
  if (typeof text !== "string") return "";
  const normalizedHome = typeof home === "string" ? home.replace(/[\\/]+$/, "") : "";
  let cleaned = text;
  if (normalizedHome.length > 1) {
    const homeVariants = normalizedHome.includes("\\")
      ? [normalizedHome, normalizedHome.replaceAll("\\", "/")]
      : [normalizedHome];
    for (const candidate of homeVariants) {
      const prefix = candidate.startsWith("/") ? "(?<![\\w.-])(?<!\\b[A-Za-z]:)" : "(?<![\\w.-])";
      const own = new RegExp(`${prefix}${escapeRegex(candidate)}(?![\\w.-])`, "g");
      cleaned = cleaned.replace(own, "~");
    }
  }
  cleaned = cleaned
    .replace(URL_CREDENTIALS, "$1[credential]@")
    .replace(URL_QUERY_SECRET, "$1[credential]")
    .replace(AUTH_HEADER, "$1[credential]")
    .replace(BEARER_TOKEN, "[credential]")
    .replace(CREDENTIAL, "[credential]")
    .replace(LOCAL_PATH, "[path]")
    .replace(ADDRESS, "[account]")
    .replace(MDNS_HOST, "[host]");
  return host ? redactHost(cleaned, host) : cleaned;
}

// What leaves this Mac when cloud sync is on. An allowlist: a new field stays
// here until it is added below, and the host name never goes out. The full
// text of a message is still on the card on this Mac.
export function outboundSnapshot(snapshot) {
  const localHost = snapshot?.collector?.host || hostname();
  const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : [];
  const outgoing = {
    generatedAt: snapshot?.generatedAt ?? null,
    collector: {
      version: snapshot?.collector?.version ?? null,
      state: snapshot?.collector?.state ?? null,
      startedAt: snapshot?.collector?.startedAt ?? null,
    },
    providers: providers
      .filter(canPublish)
      .map((provider) => ({
        id: provider.id,
        name: publishedName(provider),
        shortName: provider.shortName,
        accent: provider.accent,
        state: provider.state,
        plan: provider.plan,
        source: provider.source,
        sourceKind: provider.sourceKind,
        updatedAt: provider.updatedAt,
        billing: provider.billing,
        windows: provider.windows,
        balance: provider.balance,
        spend: provider.spend,
        usageDetails: provider.usageDetails,
        readings: provider.readings,
        message: provider.message,
        tokenUsage: provider.tokenUsage,
        tokenEstimates: provider.tokenEstimates,
      })),
  };
  // Every text, not only `message`: a hybrid card nests a second reading with
  // its own.
  return JSON.parse(JSON.stringify(outgoing, (key, value) => {
    if (key === "cycleStartAt" || key === "cycleSource") return undefined;
    if (typeof value !== "string" || STRUCTURAL_KEYS.has(key)) return value;
    return withoutLocalDetails(value, homedir(), localHost);
  }));
}
