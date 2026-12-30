import { accountOwner, splitAccountId } from "./accounts.mjs";

// Explicit source slots, never inferred from a login, email, plan or hostname.
// Leave pre-split history under the legacy id: its owner may be ambiguous.
const supported = new Set(["antigravity", "codex", "grok", "kimi"]);

function separates(id, desktop) {
  return supported.has(id) && desktop?.sources?.[id]?.separateAccounts === true;
}

// A hosted snapshot can outlive its last quota cycle by months. Do not let
// it take over the default card when an empty auto-detected tool is hidden.
// Keep grace for a delayed refresh, any live limit and non-quota readings.
function expiredHostedQuota(provider, now) {
  return provider.sourceKind === "remote_snapshot" && provider.state === "ready" &&
    !provider.balance && provider.billing !== "prepaid" &&
    Date.parse(provider.updatedAt) <= now - 86_400_000 &&
    Array.isArray(provider.windows) && provider.windows.length > 0 &&
    provider.windows.every(window => Date.parse(window?.resetsAt) <= now);
}

export function accountCards(local, remote, desktop, now = Date.now()) {
  const cards = new Map();
  function add(provider, slot) {
    const id = provider?.id;
    if (typeof id !== "string" || !id || /--(local|remote)$/.test(id)) return;
    const { base, key } = splitAccountId(id);
    const owner = accountOwner(base);
    const config = desktop?.sources?.[base];
    if (config?.mode === "off" || desktop?.sources?.[owner]?.mode === "off") return;
    const split = !key && separates(base, desktop);
    if (slot === "remote" && !key && !split && config?.mode !== "on" &&
        !config?.alias && expiredHostedQuota(provider, now)) return;
    let card = provider;
    if (split) {
      const alias = value => typeof value === "string"
        ? value.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").trim().replace(/\s+/g, " ").slice(0, 18)
        : "";
      const first = alias(config.localAlias);
      const second = alias(config.remoteAlias);
      const label = first && second && first !== second ? (slot === "local" ? first : second)
        : (slot === "local" ? "Local" : "Remote");
      card = { ...provider, id: base + "--" + slot, accountSlot: slot,
        name: (provider.name || base) + " · " + label };
    }
    if (!cards.has(card.id)) cards.set(card.id, card);
  }
  for (const provider of Array.isArray(local) ? local : []) add(provider, "local");
  for (const provider of Array.isArray(remote) ? remote : []) add(provider, "remote");
  return [...cards.values()];
}

// An extra account stays on this Mac unless it was set to publish.
export function canPublish(provider) {
  if (!provider || typeof provider !== "object") return false;
  const id = typeof provider.id === "string" ? provider.id : "";
  const { key } = splitAccountId(id);
  return !provider.accountSlot && !/--(local|remote)$/.test(id) &&
    (!provider.accountKey && !key || provider.accountPublish === true) &&
    provider.sourceKind !== "remote_snapshot" && provider.sourceKind !== "manual";
}

// The default account is published under the source's plain name: the hosted
// dashboard may well show no other, and an alias is for this Mac.
export function publishedName(provider) {
  if (!provider || typeof provider !== "object") return "";
  return provider.accountKey ? provider.name : provider.sourceName ?? provider.name;
}
