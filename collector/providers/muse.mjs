import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hostname } from "node:os";
import { readJson } from "../shared.mjs";

const DAY = 86_400_000;
const MAX_MUSE_FILE_BYTES = 64 * 1024;
// A figure the form cannot take. Its message names the field to correct and
// is shown on the form as it is.
export class MuseInputError extends Error {}
const identity = {
  id: "muse",
  name: "Meta Muse",
  shortName: "MU",
  accent: "#93adff",
  plan: "Personal · Free",
  source: "Manual entry from Muse Usage",
  sourceKind: "manual",
};

function parseCalendarDay(dateText) {
  if (typeof dateText !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return NaN;
  const [year, month, day] = dateText.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    return NaN;
  }
  return Date.parse(`${dateText}T00:00:00`);
}

function endOfLocalDay(dateText) {
  const start = parseCalendarDay(dateText);
  if (!Number.isFinite(start)) return NaN;
  const nextDay = new Date(`${dateText}T00:00:00`);
  return nextDay.setDate(nextDay.getDate() + 1);
}

export async function readMuseUsage(path) {
  if (!path) return null;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_MUSE_FILE_BYTES) return null;
    const input = await readJson(path);
    return normalizeMuseUsage(input, Date.parse(input.updatedAt), false);
  } catch {
    return null;
  }
}

export function normalizeMuseUsage(input, now = Date.now(), requireActive = true) {
  const remaining = input?.weeklyRemaining;
  const bonusTokens = input?.bonusTokens;
  const resetDate = input?.resetDate;
  const resetDay = parseCalendarDay(resetDate);
  const resetTime = input?.resetsAt ? Date.parse(input.resetsAt) : null;
  const lastValidTime = resetTime ?? endOfLocalDay(resetDate);
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) {
    throw new MuseInputError("Free weekly remaining must be a percentage from 0 to 100.");
  }
  if (!Number.isFinite(now) || !Number.isFinite(lastValidTime) ||
      (resetTime !== null && resetDate !== undefined && !Number.isFinite(resetDay)) ||
      (requireActive && (lastValidTime <= now || (resetTime ?? resetDay) > now + 8 * DAY))) {
    throw new MuseInputError("The weekly reset must be between now and 8 days from now.");
  }
  if (!Number.isSafeInteger(bonusTokens) || bonusTokens < 0) {
    throw new MuseInputError("Referral token balance must be a whole number, without separators.");
  }
  return {
    weeklyRemaining: remaining,
    ...(resetTime === null
      ? { resetDate }
      : { resetsAt: new Date(resetTime).toISOString() }),
    bonusTokens,
    bonusApproximate: input.bonusApproximate === true,
    updatedAt: new Date(now).toISOString(),
  };
}

export async function saveMuseUsage(path, input) {
  const data = normalizeMuseUsage(input);
  const staging = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(staging, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

export async function collectMuseUsage(env = process.env) {
  const data = await readMuseUsage(env.USAGE_HUB_MUSE_FILE?.trim());
  const expires = data?.resetsAt
    ? Date.parse(data.resetsAt)
    : endOfLocalDay(data?.resetDate);
  return {
    ...identity,
    host: hostname(),
    updatedAt: data?.updatedAt ?? "",
    state: data ? "ready" : "needs_configuration",
    windows: data ? [{
      id: "weekly",
      label: "Weekly",
      durationSeconds: 604_800,
      usedPercent: Math.round((100 - data.weeklyRemaining) * 100) / 100,
      used: null,
      limit: null,
      remaining: null,
      resetsAt: data.resetsAt ?? null,
      ...(data.resetDate ? { resetDate: data.resetDate } : {}),
    }] : [],
    balance: data ? {
      label: "Referral token balance", value: data.bonusTokens, unit: "tokens",
      approximate: data.bonusApproximate,
    } : null,
    message: !data ? "Enter the figures from your Muse Usage page."
      : expires <= Date.now() ? "This weekly snapshot has expired. Update it from Muse Usage."
      : null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}
