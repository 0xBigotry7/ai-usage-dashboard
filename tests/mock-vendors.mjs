// Loaded into a real collector ahead of its own code. Every outgoing request
// is written down and answered here, so no vendor is ever contacted.
import { appendFileSync } from "node:fs";

const at = hours => Math.floor(Date.now() / 1000) + hours * 3600;
const iso = hours => new Date(at(hours) * 1000).toISOString();

const ANSWERS = {
  "chatgpt.com/backend-api/wham/usage": () => ({
    plan_type: "plus",
    rate_limit: {
      primary_window: { limit_window_seconds: 18_000, used_percent: 12, reset_at: at(3) },
      secondary_window: { limit_window_seconds: 604_800, used_percent: 34, reset_at: at(90) },
    },
  }),
  "api.kimi.com/coding/v1/usages": () => ({
    usages: { limit_5h: { used_ratio: 0.1, reset_time: iso(2) }, limit_7d: { used_ratio: 0.45, reset_time: iso(80) } },
  }),
  "opencode.ai/inference/go/v1/usage": () => ({
    usage: { rolling: { percent: 5, resetsAt: iso(2) }, weekly: { percent: 21, resetsAt: iso(70) } },
  }),
};

globalThis.fetch = async (url, options = {}) => {
  const { hostname, pathname } = new URL(url);
  const headers = new Headers(options.headers);
  appendFileSync(process.env.TEST_REQUESTS, JSON.stringify({
    to: hostname + pathname, method: options.method ?? "GET",
    names: [...headers.keys()], sent: [...headers.values()].join(" "), body: options.body ? String(options.body) : null,
  }) + "\n");
  const answer = ANSWERS[hostname + pathname];
  if (process.env.TEST_REFUSE === hostname) return Response.json({ error: "refused" }, { status: 401 });
  return answer ? Response.json(answer()) : Response.json({}, { status: 404 });
};
