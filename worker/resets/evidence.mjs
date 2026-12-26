// Only project structured fields. A dated announcement's signal strength is
// separate from historical probabilities and observed account recoveries.
const DAY = 86400000;
const SKEW = 5 * 60000;
export const SIGNAL_MAX_AGE = 30 * 60000;
const accounts = {
  codex: ['thsottiaux', 'openai', 'openaidevs', 'codex'],
  claude: ['claudeai', 'claudedevs', 'lydiahallie', 'anthropicai'],
  gemini: ['_mohansolo', 'googleaidevs', 'antigravity'],
  kimi: ['kimi_moonshot'],
  grok: ['bot', 'grok', 'xai', 'elonmusk', 'spacexsi'],
};
const help = { claude: 'support.claude.com', codex: 'help.openai.com' };
const kinds = new Map([
  ['hard-reset', 'full'], ['partial-reset', 'partial'], ['banked-reset', 'banked'], ['boost', 'boost'],
]);
const items = list => Array.isArray(list) ? list.slice(0, 512) : [];
const iso = ms => ms == null ? null : new Date(ms).toISOString();
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  // Date.parse normalizes e.g. February 30th into March.
  const date = value.slice(0, 10);
  const midnight = Date.parse(date);
  if (!Number.isFinite(midnight) || iso(midnight).slice(0, 10) !== date || Number(value.slice(11, 13)) > 23) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// Some model runs use minute precision. Require an explicit zone and the
// same real calendar dates as announcements, even in the publisher metadata.
export function publisherTime(value) {
  if (typeof value !== 'string') return NaN;
  return timestamp(value.replace(/(T\d\d:\d\d)(?=(?:Z|[+-]\d\d:\d\d)$)/, '$1:00')) ?? NaN;
}

function freshSignalInput(value, nowMs) {
  const ms = publisherTime(value);
  return Number.isFinite(ms) && ms >= nowMs - SIGNAL_MAX_AGE && ms <= nowMs + SKEW;
}

function reference(provider, link, tweetId) {
  if (typeof provider !== 'string' || !Object.hasOwn(accounts, provider) ||
      typeof link !== 'string' || link.length > 1024 || !link.startsWith('https://')) return;
  let url;
  try { url = new URL(link); } catch { return; }
  if (url.username || url.password || url.port) return;
  if (['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'].includes(url.hostname)) {
    const match = /^\/(\w{1,15})\/status\/([1-9]\d{0,19})\/?$/.exec(url.pathname);
    if (!match || !accounts[provider].includes(match[1].toLowerCase()) ||
        (tweetId != null && tweetId !== match[2])) return;
    return { id: provider + ':x:' + match[2], sourceUrl: 'https://x.com/' + match[1] + '/status/' + match[2] };
  }
  const article = /^\/[a-z]{2}(?:-[a-zA-Z]{2})?\/articles\/(\d{1,16})(?:-[\w-]+)?\/?$/.exec(url.pathname);
  if (tweetId == null && url.hostname === help[provider] && article) {
    return { id: provider + ':article:' + article[1], sourceUrl: url.origin + url.pathname };
  }
}

export function buildEvidence(raw, nowMs = Date.now()) {
  if (!Number.isFinite(nowMs)) return [];
  const groups = new Map();
  // Only a shared primary reference ties events together. Even two announcements
  // seconds apart can be for separate rounds. A cited reply is not an alias.
  function add(source, provider, link, kind, at, options = {}) {
    const ref = reference(provider, link, options.tweetId);
    const announced = timestamp(at);
    if (!ref || announced == null || announced < nowMs - 30 * DAY || announced > nowMs + SKEW) return;
    let event = groups.get(ref.id);
    // The Codex deadline feed lacks grant type. It can corroborate an existing
    // announcement, but cannot by itself establish a full quota restoration.
    if (options.corroborate && !event?.sources.includes('si')) return;
    if (options.corroborate) kind = event.kind;
    if (!['full', 'partial', 'banked', 'boost'].includes(kind)) return;
    const scheduled = timestamp(options.scheduled);
    const observed = timestamp(options.observed);
    const expires = timestamp(options.expires);
    if (options.scheduled != null && (scheduled == null || scheduled < announced ||
        scheduled > announced + 31 * DAY || scheduled < nowMs - DAY)) return;
    if (options.observed != null && (observed == null || observed < announced || observed > nowMs)) return;
    if (options.expires != null && (expires == null || expires <= announced || expires > announced + 366 * DAY)) return;
    if (!event) {
      event = { ...ref, provider, kind, announced, scheduled, observed, expires,
        provisional: true, sources: [], conflict: false };
      groups.set(ref.id, event);
    }
    if (!event.sources.includes(source)) event.sources.push(source);
    if (event.kind !== kind ||
        (scheduled != null && event.scheduled != null && Math.abs(event.scheduled - scheduled) > SKEW) ||
        (observed != null && event.observed != null && Math.abs(event.observed - observed) > SKEW) ||
        (expires != null && event.expires != null && Math.abs(event.expires - expires) > SKEW)) {
      event.conflict = true;
    }
    event.announced = Math.min(event.announced, announced);
    event.provisional &&= !!options.provisional;
    // Compare against SI's own deadline before filling missing fields. Even
    // within the ordinary merge tolerance, the score needs an exact match.
    if (options.corroborate && event.kind === 'full' && event.scheduled === scheduled &&
        scheduled > nowMs && options.signalScore != null) {
      event.signalScore = options.signalScore;
    }
    event.scheduled ??= scheduled;
    event.observed ??= observed;
    event.expires ??= expires;
  }

  for (const entry of items(raw?.si?.data)) {
    const latest = entry?.latest_reset;
    if (latest?.kind === 'reset' && latest.announced === true &&
        ['curated', 'provisional'].includes(latest.verification)) {
      add('si', entry.id, latest.source?.url, latest.reset_type, latest.announced_at,
        { expires: latest.usable_until, provisional: latest.verification === 'provisional',
          tweetId: typeof latest.id === 'string' && /^\d+$/.test(latest.id) ? latest.id : undefined });
    }
    const plan = entry?.scheduled_reset;
    if (plan?.scheduled_for && ['pending', 'awaiting_confirmation'].includes(plan.status)) {
      // SI's observed_at is when the announcement was seen, not when usage dropped.
      add('si', entry.id, plan.tweet_url, plan.reset_type, plan.observed_at,
        { tweetId: plan.tweet_id, scheduled: plan.scheduled_for, provisional: true });
    }
  }
  for (const item of items(raw?.ai?.items)) {
    if (item?.evidence !== 'verified') continue;
    if (item.provider === 'gemini' && ![item.id, item.headline, item.body].some(v =>
      typeof v === 'string' && /\bantigravity\b/i.test(v))) continue;
    add('ai', item.provider, item.sourceUrl, kinds.get(item.kind), item.publishedAt);
  }
  for (const event of items(raw?.timeline?.events)) {
    if (event?.group !== 'reset' || event.type !== 'reset' || event.preview !== false ||
        event.scope !== 'global' || event.banked_grant !== false ||
        (event.reset_kind != null && event.reset_kind !== 'full') ||
        ![null, undefined, 'pending', 'confirmed', 'verified'].includes(event.reset_verification_status) ||
        event.source !== 'operator-observed' || event.confirmed !== true ||
        event.announcement_state !== 'announced' || event.observation_result !== 'reset_observed' ||
        !event.observed_at) continue;
    add('codex', 'codex', event.url, 'full', event.announced_at, { observed: event.observed_at, tweetId: event.id });
  }
  const signal = raw?.odds?.official_signal;
  const alert = raw?.odds?.latest_alert;
  if (signal?.kind === 'signal' && signal.signal_type === 'dated_commitment' &&
      signal.window?.target_kind === 'deadline' && signal.window.target_at &&
      !signal.corrected && !signal.retracted && !alert?.corrected && !alert?.retracted &&
      (alert?.state == null || alert.state === 'active')) {
    const value = signal.score?.value;
    const valid = Number.isInteger(value) && value >= 0 && value <= 100 &&
      typeof signal.tweet_id === 'string' && (alert?.id == null || alert.id === signal.tweet_id) &&
      (alert?.window?.target_at == null || timestamp(alert.window.target_at) === timestamp(signal.window.target_at)) &&
      freshSignalInput(raw.odds.updated_at, nowMs) && freshSignalInput(raw.si?.meta?.generated_at, nowMs);
    add('codex', 'codex', signal.url, null, signal.at,
      { scheduled: signal.window.target_at, tweetId: signal.tweet_id, provisional: true,
        corroborate: true, signalScore: valid ? value : null });
  }

  // Reserve space for the newest announcement and latest meter observation.
  // Old observations must not crowd out a more recent, still unconfirmed round.
  const priority = e => !e.conflict && e.observed == null && e.scheduled != null && e.scheduled >= nowMs ? 1 : 0;
  const result = [];
  const selected = new Map();
  for (const e of [...groups.values()].sort((a, b) => priority(b) - priority(a) || b.announced - a.announced)) {
    const list = selected.get(e.provider) ?? [];
    if (list.length >= 2 && (e.conflict || e.observed == null || list.some(x => !x.conflict && x.observed != null))) continue;
    list.push(e);
    selected.set(e.provider, list);
    result.push({
      id: e.id, provider: e.provider, kind: e.kind, announcedAt: iso(e.announced),
      scheduledAt: e.conflict ? null : iso(e.scheduled),
      observedAt: e.conflict ? null : iso(e.observed),
      expiresAt: e.conflict ? null : iso(e.expires),
      provisional: e.provisional || e.conflict,
      sourceUrl: e.sourceUrl, sources: e.sources, conflict: e.conflict,
      ...(!e.conflict && e.observed == null && e.signalScore != null ? { signalScore: e.signalScore } : {}),
    });
  }
  return result;
}
