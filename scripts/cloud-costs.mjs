// Operator-only check. Keep the collector and its users out of the monitoring path.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 86_400_000;
const HOUR = DAY / 24;
const paid = {
  requests: { included: 10_000_000, usdPerMillion: 0.30 },
  cpuMs: { included: 30_000_000, usdPerMillion: 0.02 },
  rowsRead: { included: 25_000_000_000, usdPerMillion: 0.001 },
  rowsWritten: { included: 50_000_000, usdPerMillion: 1 },
};

class MonitorError extends Error {}

function billingPeriod(now, day) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const renewal = m => Math.min(Date.UTC(year, m, day), Date.UTC(year, m + 1, 0));
  const start = now < renewal(month) ? month - 1 : month;
  return [renewal(start), renewal(start + 1)];
}

const iso = ms => new Date(ms).toISOString();

// No dimensions: each alias returns just one sum, including for a shared account.
function totals(alias, from, to, target) {
  const range = `datetime_geq: "${iso(from)}", datetime_lt: "${iso(to)}"`;
  const worker = target ? `, scriptName: "${target.script}"` : "";
  const db = target ? `, databaseId: "${target.database}"` : "";
  return `
    ${alias}Workers: workersInvocationsAdaptive(limit: 1, filter: {${range}${worker}}) {
      sum { requests cpuTimeUs }
    }
    ${alias}D1: d1AnalyticsAdaptiveGroups(limit: 1, filter: {${range}${db}}) {
      sum { rowsRead rowsWritten }
    }`;
}

function counters(data, alias) {
  function value(dataset, field) {
    const groups = data[alias + dataset];
    if (Array.isArray(groups) && groups.length === 0) return 0;
    const count = groups?.[0]?.sum?.[field];
    if (!Array.isArray(groups) || groups.length !== 1 || !Number.isFinite(count) || count < 0) {
      throw new MonitorError("Missing or invalid analytics. Check access and the GraphQL schema.");
    }
    return count;
  }
  return {
    requests: value("Workers", "requests"),
    cpuMs: value("Workers", "cpuTimeUs") / 1000,
    rowsRead: value("D1", "rowsRead"),
    rowsWritten: value("D1", "rowsWritten"),
  };
}

export async function checkCosts(env, { now = Date.now(), request = fetch } = {}) {
  const { CLOUDFLARE_ACCOUNT_ID: accountTag, CLOUDFLARE_API_TOKEN: token,
    BURNRINGS_D1_ID: database, BURNRINGS_WORKER: script = "ai-usage-league" } = env;
  const day = Number(env.BURNRINGS_RENEWAL_DAY);
  const warning = Number(env.BURNRINGS_WARN_PERCENT ?? 80);
  const growth = Number(env.BURNRINGS_SPIKE_FACTOR ?? 3);
  if (!token || /\s/.test(token) || !/^[a-f0-9]{32}$/i.test(accountTag) ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(database) ||
      !/^[a-z0-9_-]{1,63}$/i.test(script) || !Number.isInteger(day) || day < 1 || day > 31 ||
      !(warning > 0 && warning <= 100) || !(Number.isFinite(growth) && growth > 1)) {
    throw new MonitorError("Invalid cloud monitoring configuration. See docs/cloud-costs.md.");
  }

  const cutoff = Math.floor(now / HOUR) * HOUR;
  const [start, end] = billingPeriod(cutoff, day);
  const target = { script, database };
  const query = `query CostCheck($accountTag: string!) {
    viewer { accounts(filter: {accountTag: $accountTag}) {
      ${start < cutoff ? totals("cycle", start, cutoff) : ""}
      ${totals("latest", cutoff - DAY, cutoff, target)}
      ${totals("previous", cutoff - 8 * DAY, cutoff - DAY, target)}
    } }
  }`;
  const response = await request("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables: { accountTag } }),
  });
  if (!response.ok) throw new MonitorError(`Cloudflare Analytics returned HTTP ${response.status}.`);
  const payload = await response.json();
  const accounts = payload?.data?.viewer?.accounts;
  if (payload?.errors?.length || !Array.isArray(accounts) || accounts.length !== 1 || !accounts[0]) {
    throw new MonitorError("Incomplete Cloudflare response. Check Account Analytics read access.");
  }

  const [data] = accounts;
  const latest = counters(data, "latest");
  const previous = counters(data, "previous");
  const cycle = start < cutoff ? counters(data, "cycle") : null;
  const alerts = [];
  const account = {};
  const service = {};
  let estimatedOverage = 0;
  // A first-day backfill is a poor basis for a month-long forecast.
  const scale = cutoff - start >= DAY ? (end - start) / (cutoff - start) : null;
  for (const [metric, { included, usdPerMillion }] of Object.entries(paid)) {
    const used = cycle?.[metric] ?? 0;
    const projected = scale ? Math.round(used * scale) : null;
    account[metric] = { used, included, projected };
    if (used >= included * warning / 100) alerts.push(`account.${metric}.threshold`);
    if (projected > included) {
      alerts.push(`account.${metric}.forecast`);
      estimatedOverage += (projected - included) / 1_000_000 * usdPerMillion;
    }
    const baseline = previous[metric] / 7;
    service[metric] = { last24h: latest[metric], priorDailyMean: Math.round(baseline) };
    // Ignore tiny denominators, including a launch with just a few requests.
    if (latest[metric] >= Math.max(included / 1000, growth * baseline)) {
      alerts.push(`service.${metric}.spike`);
    }
  }
  return {
    period: { start: iso(start), end: iso(end), measuredUntil: iso(cutoff) },
    account, service, projectedOverageUSD: scale ? Number(estimatedOverage.toFixed(2)) : null, alerts,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await checkCosts(process.env);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.alerts.length ? 1 : 0;
  } catch (error) {
    // Never forward API response text, headers, or transport diagnostics to a scheduler.
    console.error(error instanceof MonitorError ? error.message : "Cloudflare analytics unavailable.");
    process.exitCode = 2;
  }
}
