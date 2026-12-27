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

const FIXED_TZ_OFFSETS = {
  PST: -480, PDT: -420,
  EST: -300, EDT: -240,
  CST: -360, CDT: -300,
  MST: -420, MDT: -360,
  UTC: 0, GMT: 0,
};
const IANA_TZ_MAP = {
  PT: 'America/Los_Angeles',
  ET: 'America/New_York',
  CT: 'America/Chicago',
  MT: 'America/Denver',
};

function tzWallParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const map = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year, month: map.month, day: map.day,
    hour: map.hour === 24 ? 0 : map.hour, minute: map.minute,
  };
}

// Deterministically parse an explicit official vendor deadline phrase (e.g.
// "Tomorrow there is another one... Lands by 4pm PST.") when upstream omits a
// structured window.target_at. Strictly anchored to the mentioned timezone's
// local calendar date at announcedMs and bounded to (announcedMs, +7d].
export function parseOfficialDeadline(text, announcedMs) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 2000 || !Number.isFinite(announcedMs)) {
    return null;
  }
  const clean = text.replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
  const sentences = clean.split(/[.!?\n]+/).map(s => s.trim()).filter(Boolean);
  const timePattern = /\b(?:by|at|around|before)\s+(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?\s*(PST|PDT|PT|EST|EDT|ET|CST|CDT|CT|MST|MDT|MT|UTC|GMT)\b/i;
  const pastPattern = /\b(?:yesterday|was\s+at|ended\s+(?:at|by)|finished\s+(?:at|by)|completed\s+(?:at|by))\b/i;
  const deliveryPattern = /\b(?:lands?|landing|resets?|resetting|rolls?\s+out|drops?|dropping|goes?\s+live|live|starts?|starting)\b/i;

  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (pastPattern.test(sentence)) continue;
    const match = timePattern.exec(sentence);
    if (!match) continue;
    const rawHour = Number(match[1]);
    const minuteStr = match[2];
    const meridiem = match[3]?.toLowerCase() ?? null;
    const zone = match[4].toUpperCase();
    let hour24;
    if (meridiem) {
      if (rawHour < 1 || rawHour > 12) continue;
      hour24 = meridiem === 'pm' ? (rawHour === 12 ? 12 : rawHour + 12) : (rawHour === 12 ? 0 : rawHour);
    } else {
      if (minuteStr == null || rawHour < 0 || rawHour > 23) continue;
      hour24 = rawHour;
    }
    const minute = minuteStr == null ? 0 : Number(minuteStr);

    const prev = i > 0 && !pastPattern.test(sentences[i - 1]) ? sentences[i - 1] : '';
    let dayOffset = null;
    if (/\btomorrow\b/i.test(sentence)) {
      dayOffset = 1;
    } else if (/\btoday\b|\btonight\b/i.test(sentence)) {
      dayOffset = 0;
    } else if (prev && /\btomorrow\b/i.test(prev) && !/\bdone\s+now\b/i.test(prev)) {
      dayOffset = 1;
    } else if (deliveryPattern.test(sentence)) {
      dayOffset = 0;
    }
    if (dayOffset == null) continue;

    let targetMs;
    if (Object.hasOwn(FIXED_TZ_OFFSETS, zone)) {
      const offsetMs = FIXED_TZ_OFFSETS[zone] * 60000;
      const local = new Date(announcedMs + offsetMs);
      targetMs = Date.UTC(
        local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + dayOffset,
        hour24, minute, 0, 0
      ) - offsetMs;
    } else if (Object.hasOwn(IANA_TZ_MAP, zone)) {
      const iana = IANA_TZ_MAP[zone];
      const parts = tzWallParts(announcedMs, iana);
      const wallUtc = Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset, hour24, minute, 0, 0);
      targetMs = wallUtc;
      for (let step = 0; step < 2; step++) {
        const atGuess = tzWallParts(targetMs, iana);
        const guessWall = Date.UTC(atGuess.year, atGuess.month - 1, atGuess.day, atGuess.hour, atGuess.minute, 0, 0);
        targetMs += wallUtc - guessWall;
      }
    } else {
      continue;
    }

    if (Number.isFinite(targetMs) && targetMs > announcedMs && targetMs <= announcedMs + 7 * DAY) {
      return iso(targetMs);
    }
  }
  return null;
}

export function freshSignalInput(value, nowMs) {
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
    // The Codex deadline feed lacks grant type unless corroborated by SI/AI or
    // explicitly marked as a global official announcement with high confidence.
    if (options.corroborate && !(event?.sources.includes('si') || (options.allowAiCorroborate && event?.sources.includes('ai')))) return;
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
    // Compare against SI's own deadline before filling missing fields. For a
    // verified official promise whose tweet SI ingested in latest_reset without
    // populating scheduled_reset, allow attaching the parsed future deadline.
    const scheduleAligned = event.scheduled === scheduled ||
      (options.allowUnscheduledCorroborate && event.scheduled == null && scheduled != null);
    if ((options.corroborate || options.allowStandalone) && event.kind === 'full' &&
        scheduleAligned && scheduled > nowMs && options.signalScore != null) {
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
  const signalType = signal?.signal_type;
  const isCommitment = signalType === 'dated_commitment' &&
    signal.window?.target_kind === 'deadline' && Boolean(signal.window.target_at);
  const isPromise = signalType === 'promise' &&
    (signal.window == null || signal.window.target_kind === 'deadline');
  if (signal?.kind === 'signal' && (isCommitment || isPromise) &&
      !signal.corrected && !signal.retracted && !alert?.corrected && !alert?.retracted &&
      (alert?.state == null || alert.state === 'active')) {
    const value = signal.score?.value;
    const announcedMs = timestamp(signal.at);
    const existing = typeof signal.tweet_id === 'string'
      ? groups.get('codex:x:' + signal.tweet_id) : undefined;
    const explicitTarget = signal.window?.target_kind === 'deadline' ? signal.window.target_at : null;
    const inferredTarget = !explicitTarget && isPromise && announcedMs != null && existing?.scheduled == null
      ? parseOfficialDeadline(signal.summary ?? alert?.summary, announcedMs)
      : null;
    const scheduledTarget = explicitTarget ?? inferredTarget ?? (existing?.scheduled != null ? iso(existing.scheduled) : null);
    const displaySignal = raw?.odds?.reset_outlook?.display_signal;
    const allowStandalone = !existing && displaySignal?.tweet_id === signal.tweet_id &&
      displaySignal?.reset_type === 'global' && Number.isInteger(value) && value >= 80 && scheduledTarget != null;
    const freshInputs = freshSignalInput(raw.odds.updated_at, nowMs) &&
      (existing?.sources.includes('si') ? freshSignalInput(raw.si?.meta?.generated_at, nowMs) : true);
    const valid = Number.isInteger(value) && value >= 0 && value <= 100 &&
      typeof signal.tweet_id === 'string' && (alert?.id == null || alert.id === signal.tweet_id) &&
      (alert?.window?.target_at == null || explicitTarget == null || timestamp(alert.window.target_at) === timestamp(explicitTarget)) &&
      freshInputs;
    if (scheduledTarget) {
      add('codex', 'codex', signal.url, allowStandalone ? 'full' : null, signal.at,
        { scheduled: scheduledTarget, tweetId: signal.tweet_id, provisional: true,
          corroborate: !allowStandalone,
          allowStandalone,
          allowAiCorroborate: isPromise,
          allowUnscheduledCorroborate: isPromise,
          signalScore: valid ? value : null });
    }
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
      provisional: e.provisional || e.conflict || (e.observed == null && e.scheduled != null && e.scheduled > nowMs),
      sourceUrl: e.sourceUrl, sources: e.sources, conflict: e.conflict,
      ...(!e.conflict && e.observed == null && e.signalScore != null ? { signalScore: e.signalScore } : {}),
    });
  }
  return result;
}
