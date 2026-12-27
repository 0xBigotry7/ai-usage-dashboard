import { buildEvidence, publisherTime } from './evidence.mjs';
import { buildForecasts } from './forecast.mjs';

export const minute = 60_000;
export const FETCH_MAX_AGE = 120 * minute;
export const DOCUMENT_MAX_AGE = 1440 * minute;
export const DELAYED_AFTER = 360 * minute;
export const MAX_RETRY_AFTER = 60 * minute;
export const feeds = {
  si:       ['https://si-resets.com/api/v1/trackers', 5, x => Array.isArray(x.data) && x.data.length && x.meta?.generated_at],
  timeline: ['https://codex-reset.com/api/timeline', 5, x => Array.isArray(x.events) && x.events.length && x.updated_at],
  odds:     ['https://codex-reset.com/api/forecast', 5, x => x.reset_outlook?.probabilities && x.updated_at],
  ai:       ['https://airesets.dev/alert-feed.json', 15, x => Array.isArray(x.items) && x.items.length && x.checkedAt],
  forecast: ['https://airesets.dev/forecast.json', 15, x => Array.isArray(x.forecasts) && x.forecasts.length && x.checkedAt],
};
export const credits = [
  {name:'Data from SI Resets', url:'https://si-resets.com/', license:'CC BY 4.0'},
  {name:'codex-reset.com', url:'https://codex-reset.com/'},
  {name:'AI Resets', url:'https://airesets.dev/', model:'https://airesets.dev/forecast/', license:'CC BY 4.0'},
];
const iso = ms => Number.isFinite(ms) && ms !== 0 && Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : null;
const maxBytes = 768 * 1024;
const stripProto = (key, value) => (key === '__proto__' || key === 'constructor' || key === 'prototype') ? undefined : value;

async function readJSON(response) {
  const declared = Number(response.headers.get('content-length'));
  if (!response.body || declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw Error();
  }
  let text = '', length = 0;
  const decoder = new TextDecoder();
  try {
    for await (const chunk of response.body) {
      if ((length += chunk.byteLength ?? chunk.length) > maxBytes) throw Error();
      text += decoder.decode(chunk, {stream:true});
    }
  } catch (e) {
    await response.body.cancel().catch(() => {});
    throw e;
  }
  const data = JSON.parse(text + decoder.decode(), stripProto);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
  return data;
}

export async function poll(key, old, now, request = fetch) {
  if (old?.next > now && old.next <= now + MAX_RETRY_AFTER) return old;
  const [url, interval, stamp] = feeds[key];
  let next = now + interval * minute;
  let error = 'network';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await request(url, {
      headers: {Accept: 'application/json', 'User-Agent':'AI-Usage-Dashboard/1.0.0 (+https://github.com/0xBigotry7/ai-usage-dashboard)'},
      signal: controller.signal, redirect: 'manual',
    });
    if (!res.ok) {
      if (res.status === 429 || res.status === 503) {
        const retry = res.headers.get('retry-after')?.trim();
        if (retry) {
          const after = /^\d+$/.test(retry) ? now + Number(retry)*1000 : Date.parse(retry);
          if (Number.isFinite(new Date(after).getTime())) {
            next = Math.min(now + MAX_RETRY_AFTER, Math.max(next, after));
          }
        }
      }
      error = 'http_' + res.status;
      await res.body?.cancel().catch(() => {});
      throw Error();
    }
    error = 'invalid';
    const data = await readJSON(res);
    const value = stamp(data);
    const time = publisherTime(value);
    if (!Number.isFinite(time) || time > now + 5*minute || time < now - DOCUMENT_MAX_AGE ||
        time < (old?.time || 0)) throw Error();
    return {data, time, fetched: now, next, error:null};
  } catch (e) {
    if (controller.signal.aborted) error = 'timeout';
    if (error === 'network') {
      // No URL parameters or user-controlled input in this request.
      console.warn(key, String(e).slice(0,160));
    }
    return old?.data !== undefined
      ? {data: old.data, time: old.time, fetched: old.fetched, error, next}
      : {error, next};
  } finally {
    clearTimeout(timeout);
  }
}

export function assemble(records, now) {
  const raw = {}, inputs = {};
  const validNow = Number.isFinite(now);
  for (const [key, row] of Object.entries(records ?? {})) {
    const entry = row && typeof row === 'object' ? row : {};
    // Drop unreachable feeds after two hours, and even freshly retrieved
    // documents if their publisher hasn't updated them for a full day.
    const live = Boolean(validNow && entry.data && Number.isFinite(entry.fetched) && Number.isFinite(entry.time) &&
      entry.fetched <= now && entry.time <= now + 5 * minute &&
      now - entry.fetched <= FETCH_MAX_AGE && now - entry.time <= DOCUMENT_MAX_AGE);
    if (live) raw[key] = entry.data;
    inputs[key] = {publishedAt:iso(entry.time), fetchedAt:iso(entry.fetched), nextCheck:iso(entry.next),
      status: !live ? 'unavailable' : entry.error || now-entry.time > DELAYED_AFTER ? 'delayed' : 'ok', error:entry.error ?? null};
  }
  const events = buildEvidence(raw, now);
  const forecasts = buildForecasts(raw, now, events);
  return {
    version:1, generatedAt:iso(now), inputs,
    events, forecasts,
    sources:credits, licenseUrl:'https://creativecommons.org/licenses/by/4.0/',
    notes:'Public events deduplicated by original reference. Active verified vendor announcements take precedence over historical cadence baselines in forecasts (raw historical values preserved in historicalP24/historicalP48). signalScore reflects codex-reset.com official announcement strength. Antigravity uses 90 complete UTC days.',
  };
}
