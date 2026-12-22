// Explicit source slots, never inferred from a login, email, plan or hostname.
// Leave pre-split history under the legacy id: its owner may be ambiguous.
const supported = new Set(["antigravity", "codex", "grok", "kimi"]);

export function separates(id, desktop) {
  return supported.has(id) && desktop.sources?.[id]?.separateAccounts === true;
}

export function accountCards(local, remote, desktop) {
  const cards = new Map();
  function add(provider, slot) {
    const base = provider.id;
    if (typeof base !== "string" || /--(local|remote)$/.test(base)) return;
    const config = desktop.sources?.[base];
    if (config?.mode === "off") return;
    let card = provider;
    if (separates(base, desktop)) {
      const alias = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 18) : "";
      const first = alias(config.localAlias);
      const second = alias(config.remoteAlias);
      const label = first && second && first !== second ? (slot === "local" ? first : second)
        : (slot === "local" ? "Local" : "Remote");
      card = { ...provider, id: base + "--" + slot, accountSlot: slot,
        name: provider.name + " · " + label };
    }
    if (!cards.has(card.id)) cards.set(card.id, card);
  }
  for (const provider of local) add(provider, "local");
  for (const provider of remote) add(provider, "remote");
  return [...cards.values()];
}

// An extra account stays on this Mac unless it was set to publish.
export function canPublish(provider) {
  return !provider.accountSlot && (!provider.accountKey || provider.accountPublish === true) &&
    provider.sourceKind !== "remote_snapshot" && provider.sourceKind !== "manual";
}

// The default account is published under the source's plain name: the hosted
// dashboard may well show no other, and an alias is for this Mac.
export function publishedName(provider) {
  return provider.accountKey ? provider.name : provider.sourceName ?? provider.name;
}
