import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkCosts } from "../scripts/cloud-costs.mjs";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_API_TOKEN: "synthetic-only",
  BURNRINGS_D1_ID: "00000000-0000-0000-0000-000000000000",
  BURNRINGS_RENEWAL_DAY: "20",
};
const now = Date.parse("2026-12-30T17:32:09Z");
function sample(alias, requests = 0, cpuTimeUs = 0, rowsRead = 0, rowsWritten = 0) {
  return {
    [alias + "Workers"]: [{ sum: { requests, cpuTimeUs } }],
    [alias + "D1"]: [{ sum: { rowsRead, rowsWritten } }],
  };
}
function response(fields = {}, extra = {}) {
  const all = { ...sample("cycle"), ...sample("latest"), ...sample("previous"), ...fields };
  return Response.json({ data: { viewer: { accounts: [all] } }, ...extra });
}

test("one read-only query separates shared billing totals and nonoverlapping service windows", async () => {
  const request = async (url, options) => {
    assert.equal(url, "https://api.cloudflare.com/client/v4/graphql");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer synthetic-only");
    const { query, variables } = JSON.parse(options.body);
    assert.deepEqual(variables, { accountTag: env.CLOUDFLARE_ACCOUNT_ID });
    assert.doesNotMatch(query, /synthetic-only|mutation|dimensions/);
    assert.match(query, /cycleWorkers: .*"2026-12-20T00:00:00.000Z".*"2026-12-30T17:00:00.000Z"}/);
    assert.match(query, /latestWorkers: .*"2026-12-29T17:00:00.000Z".*scriptName: "ai-usage-league"/);
    assert.match(query, /previousD1: .*"2026-12-22T17:00:00.000Z".*"2026-12-29T17:00:00.000Z".*databaseId:/);
    assert.equal(query.match(/databaseId:/g).length, 2);
    assert.equal(query.match(/scriptName:/g).length, 2);
    return response({ ...sample("cycle", 10, 1234000), ...sample("latest", 45, 2000, 10, 49999),
      ...sample("previous", 70, 35000) });
  };
  const result = await checkCosts(env, { now, request });
  assert.equal(result.period.end, "2027-01-20T00:00:00.000Z");
  assert.equal(result.account.cpuMs.used, 1234);
  assert.deepEqual(result.service.cpuMs, { last24h: 2, priorDailyMean: 5 });
  assert.deepEqual(result.alerts, []);
  assert.equal(result.projectedOverageUSD, 0);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-only|a{32}|00000000-/);
});

test("forecast uses the actual cycle length and charges only the excess once across the account", async () => {
  const result = await checkCosts(env, {
    now: Date.parse("2026-04-04T00:01:00Z"),
    request: async () => response({
      ...sample("cycle", 6_000_000, 15_000_000_000, 15_000_000_000, 40_000_000),
      ...sample("latest", 50000, 60_000_000, 1000, 50000),
      ...sample("previous", 140000, 0, 100, 70000),
    }),
  });
  assert.equal(result.account.rowsWritten.projected, 82666667);
  assert.equal(result.projectedOverageUSD, 39.41);
  assert.deepEqual(result.alerts, [
    "account.requests.forecast", "account.cpuMs.forecast", "service.cpuMs.spike",
    "account.rowsRead.forecast", "account.rowsWritten.threshold", "account.rowsWritten.forecast",
    "service.rowsWritten.spike",
  ]);
});

test("calendar rollover clamps the renewal day and suppresses first-day projections", async () => {
  const cfg = { ...env, BURNRINGS_RENEWAL_DAY: "31", BURNRINGS_WARN_PERCENT: "50", BURNRINGS_SPIKE_FACTOR: "4" };
  const target = Date.parse("2028-02-29T00:03:00Z");
  const first = await checkCosts(cfg, { now: target, request: async (_, options) => {
    assert.doesNotMatch(options.body, /cycleWorkers|cycleD1/);
    return response({ latestWorkers: [], latestD1: [] });
  } });
  assert.equal(first.period.start, "2028-02-29T00:00:00.000Z");
  assert.equal(first.period.end, "2028-03-31T00:00:00.000Z");
  assert.equal(first.projectedOverageUSD, null);
  assert.equal(first.account.requests.projected, null);
  const later = await checkCosts(cfg, { now: target + 3600000, request: async () => response({
    ...sample("cycle", 5_000_000), ...sample("latest", 30000), ...sample("previous", 70000),
  }) });
  assert.deepEqual(later.alerts, ["account.requests.threshold"]);
});

test("configuration errors stay offline and partial analytics cannot silently look healthy", async () => {
  for (const patch of [
    { BURNRINGS_RENEWAL_DAY: "0" }, { BURNRINGS_WORKER: '" } }' }, { BURNRINGS_D1_ID: "" },
    { CLOUDFLARE_API_TOKEN: "" }, { BURNRINGS_WARN_PERCENT: "101" }, { BURNRINGS_SPIKE_FACTOR: "1" },
  ]) {
    await assert.rejects(checkCosts({ ...env, ...patch }, { now, request: assert.fail }), /configuration/);
  }
  for (const value of [
    new Response("private-error-body", { status: 403 }),
    response({}, { errors: [{ message: "private-error-body" }] }),
    response({ cycleD1: null }), response({ latestWorkers: [{ sum: {} }] }), response({ previousD1: [{}] }),
  ]) {
    await assert.rejects(checkCosts(env, { now, request: async () => value }),
      error => !error.message.includes("private-error-body") && /Cloudflare|analytics/.test(error.message));
  }
  const script = fileURLToPath(new URL("../scripts/cloud-costs.mjs", import.meta.url));
  const cmd = spawnSync(process.execPath, [script], { env: { CLOUDFLARE_API_TOKEN: "synthetic-only" }, encoding: "utf8" });
  assert.equal(cmd.status, 2);
  assert.doesNotMatch(cmd.stderr, /synthetic-only/);
});
