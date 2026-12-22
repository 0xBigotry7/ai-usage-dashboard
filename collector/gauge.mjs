// One description of a plan card's rings, for every surface that draws them.
//
// A ring is a limit that can stop work on its own. Limits on the same
// allowance share a pool, longest window first (the outermost ring); a
// second allowance inside the same plan is a second pool, drawn as a smaller
// dial. A split of one allowance by app or by model is not a limit and gets
// no ring.

import { splitAccountId } from "./accounts.mjs";

const DAY = 86_400;
const MAX_RINGS_PER_POOL = 3;

// A limit another source reads for the same plan: it joins that plan's card
// as a ring instead of standing as a card of its own.
const SCOPED_SOURCES = {
  "claude-fable": { into: "claude", scope: "Fable" },
};

// Where a source has a preferred layout that the ring count alone does not
// give.
const DEFAULT_VIEW = {
  "opencode-go": "inside",
};

function span(window) {
  const seconds = Number(window.durationSeconds);
  if (seconds >= 27 * DAY) return { caption: "This month", tag: "Mo", long: "Monthly" };
  if (seconds >= 6 * DAY) return { caption: "This week", tag: "Wk", long: "Weekly" };
  if (seconds === 18_000) return { caption: "This session", tag: "5h", long: "5-hour" };
  const label = String(window.label ?? window.id ?? "Limit");
  return { caption: label, tag: label, long: label };
}

function ring(source, window, scope = null) {
  const names = span(window);
  return {
    id: scope ? `${source}:${window.id}` : String(window.id),
    source,
    windowId: String(window.id),
    scope,
    caption: scope ? `${scope} ${names.caption.toLowerCase()}` : names.caption,
    tag: scope ?? names.tag,
    long: scope ? `${scope} ${names.long.toLowerCase()}` : names.long,
    durationSeconds: Number.isFinite(window.durationSeconds) ? window.durationSeconds : null,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt ?? null,
    resetDate: window.resetDate ?? null,
  };
}

function usable(window) {
  return window && Number.isFinite(window.usedPercent);
}

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "pool";
}

export function buildGauge(provider, scopedRings = []) {
  if (!provider || provider.billing === "prepaid") return null;
  const pools = new Map();
  for (const window of (provider.windows ?? []).filter(usable)) {
    const key = typeof window.group === "string" ? window.group : "";
    if (!pools.has(key)) {
      pools.set(key, {
        id: key ? slug(key) : "main",
        name: key || null,
        brand: typeof window.groupBrand === "string" ? window.groupBrand : null,
        rank: Number.isFinite(window.groupRank) ? window.groupRank : pools.size,
        rings: [],
      });
    }
    pools.get(key).rings.push(ring(provider.id, window));
  }
  if (!pools.size) return null;

  const ordered = [...pools.values()].sort((left, right) => left.rank - right.rank);
  // A scoped limit is part of the plan's own allowance.
  ordered[0].rings.push(...scopedRings);
  for (const pool of ordered) {
    pool.rings.sort((left, right) =>
      (right.durationSeconds ?? 0) - (left.durationSeconds ?? 0)
      || Number(Boolean(left.scope)) - Number(Boolean(right.scope)));
    pool.rings.splice(MAX_RINGS_PER_POOL);
    delete pool.rank;
  }

  let views = ["concentric"];
  if (ordered.length > 1) views = ["inside", "beside"];
  else if (ordered[0].rings.length > 1) views = ["concentric", "inside"];
  const preferred = DEFAULT_VIEW[splitAccountId(provider.id).base];
  const defaultView = views.includes(preferred) ? preferred : views[views.length > 1 && ordered.length > 1 ? 1 : 0];
  return { pools: ordered, views, defaultView };
}

// Adds `gauge` to every source that has limits to draw, and `mergedInto` to
// a source whose only limit now sits on another source's card.
export function withGauges(providers) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const scoped = new Map();
  const merged = new Map();
  // Each account's Fable joins the card of the same account.
  for (const source of providers) {
    const { base, key } = splitAccountId(source.id);
    if (!SCOPED_SOURCES[base]) continue;
    const sourceId = source.id;
    const { scope } = SCOPED_SOURCES[base];
    const into = key ? `${SCOPED_SOURCES[base].into}--${key}` : SCOPED_SOURCES[base].into;
    const target = byId.get(into);
    const window = source?.state === "ready" ? (source.windows ?? []).find(usable) : null;
    // Only a target that draws rings itself can take the extra one.
    if (!window || target?.state !== "ready" || !(target.windows ?? []).some(usable)) continue;
    scoped.set(into, [...(scoped.get(into) ?? []), ring(sourceId, window, scope)]);
    merged.set(sourceId, into);
  }
  return providers.map((provider) => {
    const gauge = merged.has(provider.id) ? null : buildGauge(provider, scoped.get(provider.id));
    return {
      ...provider,
      ...(gauge ? { gauge } : {}),
      ...(merged.has(provider.id) ? { mergedInto: merged.get(provider.id) } : {}),
    };
  });
}

// The name and mark this installation shows; the defaults are the project's.
export function branding(env = process.env) {
  const text = (value, limit) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed ? trimmed.slice(0, limit) : null;
  };
  return {
    name: text(env.USAGE_HUB_BRAND_NAME, 40) ?? "AI Usage Dashboard",
    mark: text(env.USAGE_HUB_BRAND_MARK, 16),
  };
}
