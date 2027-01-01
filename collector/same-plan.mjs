// One plan used on two computers is read by both of them. As two cards it
// looks like two plans: listed twice, shown twice in the menu bar and warned
// about twice. The sync account links computers, not provider sign-ins, so
// whether two readings are of one plan has to be told from the readings. A
// device label, a provider or a plan name proves nothing.
//
// The reset time tells it. A week runs on the account's own schedule, so every
// reading of one account ends together and those of two accounts seldom do.
// Usage is the cross-check: within a cycle it only grows, so a reading that is
// lower than an earlier one belongs to somebody else. Two accounts that do
// share a schedule are therefore told apart as soon as both have been used.
import { accountOwner } from './accounts.mjs';
import { ROLLING_SHORT_LIMITS } from './reset-events.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LENGTH = { week: 7 * DAY, session: 5 * HOUR };
// One source rounds a reset to the minute, another does not.
const SAME_RESET = MINUTE;
// Whole percents against decimals, and a provider a moment behind.
const SLACK = 1;
// The service's clock against this computer's.
const CLOCKS = 2 * MINUTE;

function span(windowId) {
  const match = /(?:^|_)(weekly|5h|five_hour)$/.exec(windowId);
  return match && (match[1] === 'weekly' ? 'week' : 'session');
}

const near = (a, b, by = SAME_RESET) => Math.abs(a - b) <= by;
// How far a time is from the nearest whole `step`.
const off = (time, step) => Math.min(time % step, step - time % step);
const last = list => list[list.length - 1];

// A reading this computer took itself, at a known moment. A balance falls
// where use of a limit grows. Counted as negative use, one rule covers both.
export function ownReading({ used = null, balance = null, unit = null, resetsAt = null, at }) {
  return { used: used ?? -balance, unit, reset: Date.parse(resetsAt), hour: Math.floor(at / HOUR), from: at, to: at };
}

// A synced sample. Known are its hour, and that it was taken before the
// service received it.
export function syncedReading(row, now) {
  const from = row.hourBucket * HOUR;
  const end = Math.max(from, Math.min(from + HOUR, now));
  return {
    used: row.usedPercent ?? -row.remainingValue, unit: row.unit ?? null, reset: Date.parse(row.resetsAt),
    hour: row.hourBucket, from, to: Math.max(from, Math.min(row.updatedAt ?? end, end)),
  };
}

const isLater = (a, b) => a.from > b.to + CLOCKS;
const isRunning = (reading, now) => reading.used > 0 && reading.reset > now;

// The readings of one cycle since this side's own use last went down. A
// provider can hand quota back and leave the reset where it was. A balance has
// no cycle and goes "down" with a top-up.
function sinceDrop(readings, reset, slack) {
  let kept = [];
  for (const reading of readings) {
    if (reset && (reading.from >= reset || (reading.used > 0 && !near(reading.reset, reset)))) continue;
    if (kept.length && reading.used < last(kept).used - slack) kept = [];
    kept.push(reading);
  }
  return kept;
}

// Whether the other computer's current reading is lower than something read
// before it. Not if the two agreed when this side last looked: what changed
// since then is only news it has not heard.
function goesBack(readings, others, slack) {
  const newest = last(readings);
  if (!newest || others.some(other => other.hour === newest.hour && Math.abs(other.used - newest.used) <= slack)) {
    return false;
  }
  const current = last(others);
  return readings.some(reading => reading.used > current.used + slack && isLater(current, reading));
}

function contradict(windowId, mine, theirs, now) {
  const own = last(mine), other = last(theirs);
  const kind = span(windowId);
  const running = [own, other].filter(reading => isRunning(reading, now));
  if (!running.length) return false;
  // Not a limit of that length, so nothing can be told from it.
  if (kind && running.some(({ reset }) => reset - now > LENGTH[kind] + 5 * MINUTE)) return true;
  // An account runs one cycle of a limit at a time.
  if (running.length === 2 && !near(own.reset, other.reset, kind ? SAME_RESET : DAY)) return true;
  const { reset } = running[0];
  return goesBack(sinceDrop(mine, reset, SLACK), theirs, SLACK) || goesBack(sinceDrop(theirs, reset, SLACK), mine, SLACK);
}

// Both computers have measured a cycle that only one account can have had.
function shareCycle(owner, windowId, mine, theirs) {
  // Before its first use a cycle can end "in seven days" at every reading.
  // Claude's schedule stands whether it is used or not.
  const measured = reading => Number.isFinite(reading.reset) && (reading.used > 0 || owner === 'claude');
  const own = mine.filter(measured), other = theirs.filter(measured);
  if (span(windowId) === 'session') {
    // In five hours the minute means little. The second does.
    const seconds = new Set(own.map(({ reset }) => Math.round(reset / 1000)));
    return other.some(({ reset }) => off(reset, MINUTE) > 1000 &&
      [-1, 0, 1].some(step => seconds.has(Math.round(reset / 1000) + step)));
  }
  // The newest one they measured. After a change of account an older one
  // would still match. An end on a quarter of an hour may be the calendar's,
  // the same for everybody. Claude's weeks are the account's own and yet end
  // on the hour.
  const newest = last(other);
  return Boolean(newest) && (owner === 'claude' || off(newest.reset, 15 * MINUTE) > 2000) &&
    own.some(({ reset }) => near(reset, newest.reset));
}

// Where the calendar ends everybody's cycle, only the figures are left. Three
// different ones, each read in the same hour on both computers, in a cycle in
// which nothing goes back, are one counter.
function moveTogether(mine, theirs) {
  const byHour = Map.groupBy(mine, reading => reading.hour);
  const equal = new Set();
  let high = 0;
  for (const { hour, used } of theirs) {
    const own = byHour.get(hour)?.map(reading => reading.used);
    if (!own) continue;
    if (Math.min(used, ...own) < high - SLACK) return false;
    high = Math.max(high, used, ...own);
    if (used > 0 && used < 100 && own.includes(used)) equal.add(used);
  }
  return equal.size >= 3;
}

function shareProgress(mine, theirs) {
  const cycles = [];
  for (const { reset } of theirs.filter(reading => reading.used > 0 && Number.isFinite(reading.reset)).reverse()) {
    if (!cycles.some(known => near(known, reset)) && cycles.push(reset) === 2) break;
  }
  return cycles.some(reset => moveTogether(sinceDrop(mine, reset, SLACK), sinceDrop(theirs, reset, SLACK)));
}

// A prepaid balance has no cycle. The same sum to the cent in the same hour is
// no accident. A round one may be: many accounts hold exactly 10.
function shareBalance(mine, theirs) {
  if (last(mine).unit !== last(theirs).unit ||
      goesBack(sinceDrop(mine, null, 0), theirs, 0) || goesBack(sinceDrop(theirs, null, 0), mine, 0)) return false;
  const own = new Set(mine.map(({ hour, unit, used }) => `${hour}|${unit}|${used}`));
  const equal = new Set(theirs.filter(({ hour, unit, used }) => used && own.has(`${hour}|${unit}|${used}`))
    .map(({ used }) => used));
  return equal.size >= 2 || [...equal].some(sum => !Number.isInteger(sum));
}

// `mine` and `theirs` hold each window's readings on one computer, oldest
// first and the current one last.
export function samePlan(providerId, mine, theirs, now) {
  const owner = accountOwner(providerId);
  let shared = false;
  for (const [windowId, other] of theirs) {
    const own = mine.get(windowId);
    if (!own?.length || !other.length) continue;
    if (windowId === 'balance') {
      shared ||= shareBalance(own, other);
      continue;
    }
    // Use of a rolling limit falls and its reset moves all the time.
    if (span(windowId) === 'session' && ROLLING_SHORT_LIMITS.has(owner)) continue;
    if (contradict(windowId, own, other, now)) return false;
    shared ||= shareCycle(owner, windowId, own, other) || shareProgress(own, other);
  }
  return shared;
}

// Of two readings of one plan, whether theirs is the newer. Inside an hour the
// order is unknown, but use only grows, so the higher one is, and a cycle that
// runs follows one that has ended.
export function isNewer(providerId, windowId, own, theirs, now) {
  if (isLater(theirs, own)) return theirs.used !== own.used || !near(theirs.reset, own.reset);
  if (isLater(own, theirs) || (span(windowId) === 'session' && ROLLING_SHORT_LIMITS.has(accountOwner(providerId)))) return false;
  return isRunning(theirs, now) && (!isRunning(own, now) || theirs.used > own.used);
}
