// One description of a plan card's rings, for every surface that draws them.
//
// A ring is a limit that can stop work on its own. Limits on the same
// allowance share a pool, longest window first (the outermost ring); a
// second allowance inside the same plan is a second pool, drawn as a smaller
// dial. A split of one allowance by app or by model is not a limit and gets
// no ring.

import { splitAccountId } from "./accounts.mjs";
import { MAX_MONTH, quotaTimestamp } from "./billing-cycle.mjs";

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
  const seconds = window.durationSeconds;
  if (seconds >= 28 * DAY - 7200 && seconds <= MAX_MONTH / 1000) return { caption: "This month", tag: "Mo", long: "Monthly" };
  if (seconds === 7 * DAY) return { caption: "This week", tag: "Wk", long: "Weekly" };
  if (seconds === 18_000) return { caption: "This session", tag: "5h", long: "5-hour" };
  const label = (typeof window.label === "string" && window.label.trim()) || String(window.id ?? "Limit");
  return { caption: label, tag: label, long: label };
}

function ring(source, window, scope = null) {
  const names = span(window);
  const end = quotaTimestamp(window.resetsAt);
  const start = quotaTimestamp(window.cycleStartAt);
  const measured = ["provider", "history", "calendar"].includes(window.cycleSource) &&
    names.tag === "Mo" && (end - start) / 1000 === window.durationSeconds;
  const dayOnly = typeof window.resetDate === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(window.resetDate) &&
    Number.isFinite(quotaTimestamp(`${window.resetDate}T00:00:00Z`));
  return {
    id: scope ? `${source}:${window.id}` : String(window.id),
    source,
    windowId: String(window.id),
    scope,
    caption: scope ? `${scope} ${names.caption.toLowerCase()}` : names.caption,
    tag: scope ?? names.tag,
    long: scope ? `${scope} ${names.long.toLowerCase()}` : names.long,
    durationSeconds: Number.isFinite(window.durationSeconds) && window.durationSeconds > 0 ? window.durationSeconds : null,
    usedPercent: window.usedPercent === 0 ? 0 : window.usedPercent,
    resetsAt: Number.isFinite(end) ? (typeof window.resetsAt === "string" ? window.resetsAt : new Date(end).toISOString()) : null,
    ...(measured ? { cycleStartAt: new Date(start).toISOString(), cycleSource: window.cycleSource } : {}),
    resetDate: dayOnly ? window.resetDate : null,
  };
}

function usableWindows(provider) {
  if (!Array.isArray(provider?.windows) || provider.billing === "prepaid") return [];
  return provider.windows.filter(w => typeof w?.id === "string" && w.id && w.id !== "balance" &&
    Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100);
}

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "pool";
}

export function buildGauge(provider, scopedRings = []) {
  if (typeof provider?.id !== "string" || !provider.id) return null;
  const pools = new Map();
  for (const window of usableWindows(provider)) {
    const key = typeof window.group === "string" ? window.group : "";
    if (!pools.has(key)) {
      pools.set(key, {
        id: key ? slug(key) : "main",
        name: key || null,
        brand: typeof window.groupBrand === "string" ? window.groupBrand : null,
        rank: Number.isFinite(window.groupRank) ? window.groupRank : pools.size,
        rings: new Map(),
      });
    }
    const pool = pools.get(key);
    if (!pool.brand && typeof window.groupBrand === "string") pool.brand = window.groupBrand;
    pool.rings.set(window.id, ring(provider.id, window));
  }
  if (!pools.size) return null;

  const ordered = [...pools.values()].sort((left, right) => left.rank - right.rank);
  const ids = new Set();
  for (const pool of ordered) {
    const base = pool.id;
    let suffix = 2;
    while (ids.has(pool.id)) pool.id = `${base}-${suffix++}`;
    ids.add(pool.id);
    pool.rings = [...pool.rings.values()];
    // A scoped limit is part of the plan's own allowance.
    if (pool === ordered[0]) pool.rings.push(...scopedRings);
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
  if (!Array.isArray(providers)) return [];
  const byId = new Map();
  for (const provider of providers) {
    if (provider && typeof provider.id === "string" && provider.id) byId.set(provider.id, provider);
  }
  const scoped = new Map();
  const merged = new Map();
  // Each account's Fable joins the card of the same account.
  for (const source of providers) {
    if (!source || typeof source.id !== "string" || !source.id || merged.has(source.id)) continue;
    const { base, key } = splitAccountId(source.id);
    if (!Object.hasOwn(SCOPED_SOURCES, base)) continue;
    const sourceId = source.id;
    const { scope } = SCOPED_SOURCES[base];
    const into = key ? `${SCOPED_SOURCES[base].into}--${key}` : SCOPED_SOURCES[base].into;
    const target = byId.get(into);
    // Keep the separate card when its source is historical, when it has
    // additional limits, or when merging would displace a plan ring.
    if (source.state !== "ready" || source.historyOnly || target?.state !== "ready" || target.historyOnly) continue;
    const windows = usableWindows(source);
    if (windows.length !== 1) continue;
    const planned = scoped.get(into) ?? [];
    const pool = buildGauge(target)?.pools[0];
    if (!pool || pool.rings.length + planned.length >= MAX_RINGS_PER_POOL) continue;
    scoped.set(into, [...planned, ring(sourceId, windows[0], scope)]);
    merged.set(sourceId, into);
  }
  return providers.map((provider) => {
    if (!provider || typeof provider !== "object") return provider;
    const gauge = merged.has(provider.id) ? null : buildGauge(provider, scoped.get(provider.id));
    const card = { ...provider };
    if (gauge) card.gauge = gauge;
    else delete card.gauge;
    if (merged.has(provider.id)) card.mergedInto = merged.get(provider.id);
    else delete card.mergedInto;
    return card;
  });
}

// The name and mark this installation shows; the defaults are the project's.
export function branding(env = process.env) {
  const text = (value, limit) => {
    if (typeof value !== "string") return null;
    const cleaned = value.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
    if (!cleaned) return null;
    // Slice cleanly without leaving a lone trailing UTF-16 high surrogate.
    let bounded = cleaned.slice(0, limit);
    if (bounded.length > 0) {
      const last = bounded.charCodeAt(bounded.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) bounded = bounded.slice(0, -1);
    }
    return bounded || null;
  };
  return {
    name: text(env?.USAGE_HUB_BRAND_NAME, 40) ?? "AI Usage Dashboard",
    mark: text(env?.USAGE_HUB_BRAND_MARK, 16),
  };
}
