import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  buildAgentSnapshot,
  buildPassiveSafeEnv,
  parseAgentArgs,
  resolveHubEndpoint,
  resolveAgentConfig,
  runAgentCommand,
  saveAgentConfigFile,
} from "../bin/agent-lib.mjs";
import {
  acquireCollectorLock,
  COLLECTOR_BUSY_CODE,
  COLLECTOR_LOCK_FILENAME,
} from "../collector/collector-lock.mjs";
import {
  aggregateDevices,
  aggregateLimits,
  carryProviderBalance,
  createFleetHubStore,
  createLimitsUploadBatcher,
  handleFleetHubRequest,
  isPeriodExpired,
  MAX_FLEET_INGEST_BYTES,
  PORTABLE_ACCOUNT_KEY_PROVIDERS,
} from "../collector/fleet-merge.mjs";
import { claudeAccountUsageEnabled } from "../collector/providers/claude-code.mjs";
import { collectLocalProviders, providerAdapters } from "../collector/providers/index.mjs";

async function makeTempDir(prefix = "burnrings-fleet-") {
  return mkdtemp(join(tmpdir(), prefix));
}

function createMemoryStream(isTTY = false) {
  let buffer = "";
  return {
    isTTY,
    write(chunk) {
      buffer += String(chunk);
      return true;
    },
    text() {
      return buffer;
    },
  };
}

function makeValidPayload(overrides = {}) {
  return {
    deviceId: "mac-mini",
    hostname: "Mac-mini",
    platform: "darwin",
    timezone: "UTC",
    updatedAt: "2026-12-27T18:00:00.000Z",
    syncUploadIntervalMs: 300_000,
    periods: {
      today: {
        periodDate: "2026-12-27",
        totalTokens: 12_000,
        costUsd: 0.42,
        clients: { claude: 8_000, codex: 4_000 },
        models: { "claude-sonnet-4-6": 8_000, "gpt-5.4": 4_000 },
        timedTokens: 6_000,
        timedOutputTokens: 1_200,
        timedDurationMs: 60_000,
      },
      month: {
        periodMonth: "2026-12",
        totalTokens: 120_000,
        costUsd: 4.2,
        clients: { claude: 80_000, codex: 40_000 },
        models: { "claude-sonnet-4-6": 80_000, "gpt-5.4": 40_000 },
      },
      allTime: {
        totalTokens: 500_000,
        costUsd: 18.5,
        clients: { claude: 350_000, codex: 150_000 },
        models: { "claude-sonnet-4-6": 350_000, "gpt-5.4": 150_000 },
      },
    },
    limits: [],
    dailyTotals: [
      {
        date: "2026-12-26",
        totalTokens: 10_000,
        costUsd: 0.35,
        clients: { claude: 10_000 },
        models: { "claude-sonnet-4-6": 10_000 },
      },
      {
        date: "2026-12-27",
        totalTokens: 12_000,
        costUsd: 0.42,
        clients: { claude: 8_000, codex: 4_000 },
        models: { "claude-sonnet-4-6": 8_000, "gpt-5.4": 4_000 },
      },
    ],
    ...overrides,
  };
}

describe("collector-lock (SQLite single-collector lock)", () => {
  it("distinguishes agent vs desktop owners on COLLECTOR_BUSY and never unlinks lock file", async () => {
    const dir = await makeTempDir("burnrings-lock-");
    try {
      const lockPath = join(dir, COLLECTOR_LOCK_FILENAME);

      // 1. Agent acquires BEGIN IMMEDIATE.
      const agentLock = acquireCollectorLock({ dir, role: "agent" });
      assert.equal(agentLock.acquired, true);
      assert.equal(agentLock.owner, "agent");
      assert.equal(agentLock.path, lockPath);
      assert.equal(existsSync(lockPath), true);
      const originalInode = statSync(lockPath).ino;

      // 2. Second agent sees COLLECTOR_BUSY owned by "agent".
      const secondAgent = acquireCollectorLock({ dir, role: "agent" });
      assert.equal(secondAgent.acquired, false);
      assert.equal(secondAgent.code, COLLECTOR_BUSY_CODE);
      assert.equal(secondAgent.owner, "agent");
      assert.match(secondAgent.message, /headless agent/i);

      // 3. Desktop attempting BEGIN EXCLUSIVE also sees owner "agent".
      const blockedDesktop = acquireCollectorLock({ dir, role: "desktop" });
      assert.equal(blockedDesktop.acquired, false);
      assert.equal(blockedDesktop.code, COLLECTOR_BUSY_CODE);
      assert.equal(blockedDesktop.owner, "agent");

      // 4. Release agent lock — file MUST remain on disk with same inode!
      agentLock.release();
      agentLock.release(); // idempotent
      assert.equal(existsSync(lockPath), true);
      assert.equal(statSync(lockPath).ino, originalInode);

      // 5. Desktop acquires BEGIN EXCLUSIVE cleanly.
      const desktopLock = acquireCollectorLock({ dir, role: "desktop" });
      assert.equal(desktopLock.acquired, true);
      assert.equal(desktopLock.owner, "desktop");

      // 6. Agent attempting BEGIN IMMEDIATE while desktop holds EXCLUSIVE detects owner "desktop".
      const blockedAgent = acquireCollectorLock({ dir, role: "agent" });
      assert.equal(blockedAgent.acquired, false);
      assert.equal(blockedAgent.code, COLLECTOR_BUSY_CODE);
      assert.equal(blockedAgent.owner, "desktop");
      assert.match(blockedAgent.message, /desktop app/i);

      // 7. Release desktop lock — file STILL not unlinked, inode preserved.
      desktopLock.release();
      assert.equal(existsSync(lockPath), true);
      assert.equal(statSync(lockPath).ino, originalInode);

      // 8. Re-acquire after release succeeds.
      const reacquired = acquireCollectorLock({ dir, role: "agent" });
      assert.equal(reacquired.acquired, true);
      reacquired.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("aggregateDevices (multi-machine usage merge & period expiry)", () => {
  it("sums active machines, retains stale devices, drops expired today/month while keeping allTime & dailyTotals", () => {
    const now = Date.parse("2026-12-28T12:00:00.000Z");

    const macbook = {
      deviceId: "macbook-pro",
      hostname: "MacBook-Pro",
      platform: "darwin",
      timezone: "UTC",
      receivedAt: "2026-12-28T11:58:00.000Z", // 2 min ago -> fresh
      syncUploadIntervalMs: 300_000,
      periods: {
        today: {
          periodDate: "2026-12-28",
          totalTokens: 50_000,
          costUsd: 1.5,
          clients: { claude: 30_000, codex: 20_000 },
          models: { "claude-opus-4-6": 30_000, "gpt-5.4": 20_000 },
          timedTokens: 12_000,
          timedOutputTokens: 2_400,
          timedDurationMs: 120_000,
          burnRateTpm: 6_000,
          outputTokPerSec: 20,
        },
        month: {
          periodMonth: "2026-12",
          totalTokens: 500_000,
          costUsd: 15.0,
          clients: { claude: 300_000, codex: 200_000 },
          models: { "claude-opus-4-6": 300_000, "gpt-5.4": 200_000 },
        },
        allTime: {
          totalTokens: 1_000_000,
          costUsd: 30.0,
          clients: { claude: 600_000, codex: 400_000 },
          models: { "claude-opus-4-6": 600_000, "gpt-5.4": 400_000 },
        },
      },
      dailyTotals: [
        { date: "2026-12-27", totalTokens: 40_000, costUsd: 1.2, clients: { claude: 40_000 }, models: { "claude-opus-4-6": 40_000 } },
        { date: "2026-12-28", totalTokens: 50_000, costUsd: 1.5, clients: { claude: 30_000, codex: 20_000 }, models: { "claude-opus-4-6": 30_000, "gpt-5.4": 20_000 } },
      ],
    };

    const macMini = {
      deviceId: "mac-mini",
      hostname: "Mac-mini",
      platform: "darwin",
      timezone: "UTC",
      receivedAt: "2026-12-28T11:55:00.000Z", // 5 min ago -> fresh
      syncUploadIntervalMs: 300_000,
      periods: {
        today: {
          periodDate: "2026-12-28",
          totalTokens: 25_000,
          costUsd: 0.75,
          clients: { claude: 25_000 },
          models: { "claude-sonnet-4-6": 25_000 },
          timedTokens: 6_000,
          timedOutputTokens: 1_200,
          timedDurationMs: 60_000,
          burnRateTpm: 6_000,
          outputTokPerSec: 20,
        },
        month: {
          periodMonth: "2026-12",
          totalTokens: 200_000,
          costUsd: 6.0,
          clients: { claude: 200_000 },
          models: { "claude-sonnet-4-6": 200_000 },
        },
        allTime: {
          totalTokens: 400_000,
          costUsd: 12.0,
          clients: { claude: 400_000 },
          models: { "claude-sonnet-4-6": 400_000 },
        },
      },
      dailyTotals: [
        { date: "2026-12-27", totalTokens: 15_000, costUsd: 0.45, clients: { claude: 15_000 }, models: { "claude-sonnet-4-6": 15_000 } },
        { date: "2026-12-28", totalTokens: 25_000, costUsd: 0.75, clients: { claude: 25_000 }, models: { "claude-sonnet-4-6": 25_000 } },
      ],
    };

    // Offline Linux box last seen yesterday (same month) -> stale, today expired, month & allTime retained!
    const linuxYesterday = {
      deviceId: "linux-box",
      hostname: "linux-box",
      platform: "linux",
      timezone: "UTC",
      receivedAt: "2026-12-27T20:00:00.000Z", // 16 hours ago -> stale
      periods: {
        today: {
          periodDate: "2026-12-27",
          totalTokens: 999_000, // MUST be excluded from today rollup
          costUsd: 99.0,
          burnRateTpm: 50_000, // MUST NOT affect live burn rate
          outputTokPerSec: 500,
        },
        month: {
          periodMonth: "2026-12",
          totalTokens: 100_000, // Same month -> included
          costUsd: 3.0,
          clients: { codex: 100_000 },
        },
        allTime: {
          totalTokens: 250_000,
          costUsd: 7.5,
          clients: { codex: 250_000 },
        },
      },
      dailyTotals: [
        { date: "2026-12-27", totalTokens: 20_000, costUsd: 0.6, clients: { codex: 20_000 }, models: { "gpt-5.4": 20_000 } },
      ],
    };

    // Offline server last seen last month -> stale, BOTH today and month expired, allTime & dailyTotals preserved!
    const oldServer = {
      deviceId: "archive-node",
      hostname: "archive-node",
      platform: "linux",
      timezone: "UTC",
      receivedAt: "2026-11-29T10:00:00.000Z",
      periods: {
        today: { periodDate: "2026-11-29", totalTokens: 88_000, costUsd: 8.8 },
        month: { periodMonth: "2026-11", totalTokens: 777_000, costUsd: 77.7 },
        allTime: { totalTokens: 300_000, costUsd: 9.0, clients: { kimi: 300_000 } },
      },
      dailyTotals: [
        { date: "2026-11-29", totalTokens: 88_000, costUsd: 8.8, clients: { kimi: 88_000 }, models: { "kimi-k2": 88_000 } },
      ],
    };

    const agg = aggregateDevices([macbook, linuxYesterday, macMini, oldServer], { now });

    // Sorted lexicographically by deviceId; stale devices NEVER deleted.
    assert.deepEqual(
      agg.devices.map((d) => d.deviceId),
      ["archive-node", "linux-box", "mac-mini", "macbook-pro"],
    );
    assert.equal(agg.deviceCount, 4);
    assert.equal(agg.activeDeviceCount, 2);
    assert.equal(agg.staleDeviceCount, 2);

    const linuxSummary = agg.devices.find((d) => d.deviceId === "linux-box");
    assert.equal(linuxSummary.stale, true);
    assert.equal(linuxSummary.expiredPeriods.today, true);
    assert.equal(linuxSummary.expiredPeriods.month, false);

    const archiveSummary = agg.devices.find((d) => d.deviceId === "archive-node");
    assert.equal(archiveSummary.stale, true);
    assert.equal(archiveSummary.expiredPeriods.today, true);
    assert.equal(archiveSummary.expiredPeriods.month, true);

    // Today rollup sums ONLY non-expired devices (macbook + macMini).
    assert.equal(agg.today.totalTokens, 75_000);
    assert.equal(agg.today.costUsd, 2.25);
    assert.equal(agg.today.clients.claude, 55_000);
    assert.equal(agg.today.clients.codex, 20_000);
    assert.equal(agg.today.timedTokens, 18_000);
    assert.equal(agg.today.timedOutputTokens, 3_600);
    assert.equal(agg.today.timedDurationMs, 180_000);
    assert.equal(agg.today.burnRateTpm, 12_000);
    assert.equal(agg.today.outputTokPerSec, 40);

    // Month rollup includes macbook + macMini + linuxYesterday (same month), excludes archive-node (Nov).
    assert.equal(agg.month.totalTokens, 800_000);
    assert.equal(agg.month.costUsd, 24.0);

    // All-time sums ALL 4 devices including stale ones.
    assert.equal(agg.allTime.totalTokens, 1_950_000);
    assert.equal(agg.allTime.costUsd, 58.5);
    assert.equal(agg.allTime.clients.kimi, 300_000);

    // Daily totals unioned by date (overlapping 2026-12-27 counted once as 1 active day!).
    assert.equal(agg.dailyTotals.length, 3);
    assert.equal(agg.activeDays, 3);
    const dec27 = agg.dailyTotals.find((d) => d.date === "2026-12-27");
    assert.equal(dec27.totalTokens, 75_000);
    assert.equal(dec27.costUsd, 2.25);
    assert.deepEqual(dec27.devices, ["linux-box", "mac-mini", "macbook-pro"]);
  });

  it("honors adaptive syncUploadIntervalMs * 2 staleness and preserves fresh device TZ boundaries", () => {
    const now = Date.parse("2026-12-28T03:00:00.000Z"); // 2026-12-27 19:00 PST
    const slowPstDevice = {
      deviceId: "pst-mac",
      hostname: "PST-Mac",
      platform: "darwin",
      timezone: "America/Los_Angeles",
      receivedAt: "2026-12-28T02:45:00.000Z", // 15 min ago -> fresh because interval=600_000 -> threshold=1_200_000!
      syncUploadIntervalMs: 600_000,
      periods: {
        today: { periodDate: "2026-12-27", totalTokens: 10_000, costUsd: 0.3 },
        month: { periodMonth: "2026-12", totalTokens: 10_000, costUsd: 0.3 },
        allTime: { totalTokens: 10_000, costUsd: 0.3 },
      },
      dailyTotals: [],
    };

    const agg = aggregateDevices([slowPstDevice], { now, staleAfterMs: 600_000 });
    assert.equal(agg.devices[0].stale, false);
    assert.equal(agg.devices[0].staleAfterMs, 1_200_000);
    assert.equal(agg.today.totalTokens, 10_000);
    assert.equal(agg.deviceDates["pst-mac"].today, "2026-12-27");

    // Verify isPeriodExpired directly: fresh device is never expired, stale PST device on same PST day is not expired.
    assert.equal(
      isPeriodExpired("today", { periodDate: "2026-12-27" }, { now, stale: false, timezone: "UTC" }),
      false,
    );
    assert.equal(
      isPeriodExpired("today", { periodDate: "2026-12-27" }, { now, stale: true, timezone: "America/Los_Angeles" }),
      false,
    );
    assert.equal(
      isPeriodExpired("today", { periodDate: "2026-12-26" }, { now, stale: true, timezone: "America/Los_Angeles" }),
      true,
    );
  });
});

describe("aggregateLimits (NEVER sums quotas, election tuple, balance carryover, merge safety)", () => {
  it("never sums quotas, elects by (!stale -> statusRank -> windowCount -> updatedAt), and carries cash balance", () => {
    const now = Date.parse("2026-12-28T12:00:00.000Z");

    const devices = [
      {
        deviceId: "mac-a",
        hostname: "Mac-A",
        receivedAt: "2026-12-28T11:59:00.000Z",
        limits: [
          {
            provider: "claude",
            accountKey: "acct-main",
            status: "ready",
            updatedAt: "2026-12-28T11:58:00.000Z",
            windows: [
              { id: "five_hour", usedPercent: 45 },
              { id: "weekly", usedPercent: 30 },
            ],
            balance: null,
          },
          {
            provider: "claude",
            accountKey: "acct-work",
            status: "ready",
            updatedAt: "2026-12-28T11:57:00.000Z",
            windows: [{ id: "five_hour", usedPercent: 12 }],
            balance: null,
          },
          {
            // Non-portable device-local provider
            provider: "kimi",
            accountKey: "local-a",
            status: "ready",
            updatedAt: "2026-12-28T11:59:00.000Z",
            windows: [{ id: "weekly", usedPercent: 22 }],
          },
        ],
      },
      {
        deviceId: "mac-b",
        hostname: "Mac-B",
        receivedAt: "2026-12-28T11:58:30.000Z",
        limits: [
          {
            // Older reading of SAME claude account carrying prepaid cash balance!
            provider: "claude",
            accountKey: "acct-main",
            status: "ready",
            updatedAt: "2026-12-28T11:52:00.000Z",
            windows: [{ id: "five_hour", usedPercent: 40 }],
            balance: { amount: 24.75, currency: "USD" },
          },
          {
            // Non-portable kimi with different local key -> must collapse to single best row!
            provider: "kimi",
            accountKey: "local-b",
            status: "rate_limited",
            updatedAt: "2026-12-28T11:55:00.000Z",
            windows: [{ id: "weekly", usedPercent: 90 }],
          },
        ],
      },
    ];

    const limits = aggregateLimits(devices, { now });

    // Portable `claude` keeps BOTH distinct accounts ("acct-main" and "acct-work").
    const claudeRows = limits.filter((row) => row.provider === "claude");
    assert.equal(claudeRows.length, 2);
    assert.deepEqual(
      claudeRows.map((row) => row.accountKey),
      ["acct-main", "acct-work"],
    );

    const mainClaude = claudeRows.find((row) => row.accountKey === "acct-main");
    // NEVER summed (45%, NOT 85%!)
    assert.equal(mainClaude.windows[0].usedPercent, 45);
    assert.equal(mainClaude.windows.length, 2);
    assert.equal(mainClaude.deviceId, "mac-a");
    // Balance carried from mac-b onto mac-a winner!
    assert.deepEqual(mainClaude.balance, { amount: 24.75, currency: "USD" });

    // Non-portable `kimi` collapses to 1 single best row (`ready` beats `rate_limited`).
    const kimiRows = limits.filter((row) => row.provider === "kimi");
    assert.equal(kimiRows.length, 1);
    assert.equal(kimiRows[0].status, "ready");
    assert.equal(kimiRows[0].deviceId, "mac-a");

    // Verify all 11 portable providers are registered.
    for (const id of [
      "claude",
      "codex",
      "opencode",
      "zai",
      "zaiteam",
      "deepseek",
      "openrouter",
      "volcengine",
      "alibaba",
      "relay",
      "antigravity",
    ]) {
      assert.equal(PORTABLE_ACCOUNT_KEY_PROVIDERS.has(id), true, `expected ${id} to be portable`);
    }
  });

  it("enforces Hub Merge Safety Guarantee: empty or passive notConfigured/disabled agent NEVER wipes primary's live or retained quota", () => {
    const now = Date.parse("2026-12-28T12:00:00.000Z");

    const primaryStaleRetained = {
      deviceId: "macbook-primary",
      hostname: "MacBook-Pro",
      receivedAt: "2026-12-28T11:30:00.000Z", // 30 min ago -> stale retained!
      limits: [
        {
          provider: "claude",
          accountKey: "acct-1",
          status: "ready",
          updatedAt: "2026-12-28T11:30:00.000Z",
          windows: [{ id: "five_hour", usedPercent: 62 }],
        },
        {
          provider: "kimi",
          status: "ready",
          updatedAt: "2026-12-28T11:30:00.000Z",
          windows: [{ id: "weekly", usedPercent: 18 }],
        },
      ],
    };

    const passiveEmptyMini = {
      deviceId: "mac-mini-empty",
      hostname: "Mac-mini-1",
      receivedAt: "2026-12-28T11:59:50.000Z", // fresh!
      limits: [],
    };

    const passiveDisabledMini = {
      deviceId: "mac-mini-disabled",
      hostname: "Mac-mini-2",
      receivedAt: "2026-12-28T11:59:55.000Z", // fresh!
      limits: [
        { provider: "claude", accountKey: "acct-1", status: "disabled", windows: [], updatedAt: "2026-12-28T11:59:55.000Z" },
        { provider: "claude", accountKey: null, status: "notConfigured", windows: [], updatedAt: "2026-12-28T11:59:55.000Z" },
        { provider: "kimi", status: "needs_configuration", windows: [], updatedAt: "2026-12-28T11:59:55.000Z" },
      ],
    };

    const merged = aggregateLimits([primaryStaleRetained, passiveEmptyMini, passiveDisabledMini], { now });

    const claudeRows = merged.filter((r) => r.provider === "claude");
    assert.equal(claudeRows.length, 1);
    assert.equal(claudeRows[0].status, "ready");
    assert.equal(claudeRows[0].windows[0].usedPercent, 62);
    assert.equal(claudeRows[0].deviceId, "macbook-primary");

    const kimiRows = merged.filter((r) => r.provider === "kimi");
    assert.equal(kimiRows.length, 1);
    assert.equal(kimiRows[0].status, "ready");
    assert.equal(kimiRows[0].windows[0].usedPercent, 18);
    assert.equal(kimiRows[0].deviceId, "macbook-primary");
  });

  it("carryProviderBalance only carries across matching identities without mutating inputs", () => {
    const winner = { provider: "claude", accountKey: "a1", balance: null };
    const sameIdentityLoser = { provider: "claude", accountKey: "a1", balance: { amount: 10, currency: "USD" } };
    const differentIdentityLoser = { provider: "claude", accountKey: "a2", balance: { amount: 99, currency: "USD" } };

    const carried = carryProviderBalance(winner, sameIdentityLoser);
    assert.deepEqual(carried.balance, { amount: 10, currency: "USD" });
    assert.equal(winner.balance, null); // input untouched

    const unchanged = carryProviderBalance(winner, differentIdentityLoser);
    assert.equal(unchanged.balance, null);
  });
});

describe("createLimitsUploadBatcher (quiet debounce + max-wait cap + immediate flush)", () => {
  it("coalesces bursts within quietMs, caps at maxWaitMs, and cancels timers on flushNow", () => {
    let clock = 0;
    let nextId = 1;
    const timers = new Map();
    const flushes = [];

    const fakeSetTimeout = (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, due: clock + ms });
      return id;
    };
    const fakeClearTimeout = (id) => {
      timers.delete(id);
    };
    const advanceBy = (ms) => {
      const target = clock + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.due <= target && (!earliest || entry.due < earliest.due)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        clock = earliest.due;
        timers.delete(earliestId);
        earliest.fn();
      }
      clock = target;
    };

    const batcher = createLimitsUploadBatcher({
      quietMs: 1_000,
      maxWaitMs: 3_000,
      now: () => clock,
      setTimeoutImpl: fakeSetTimeout,
      clearTimeoutImpl: fakeClearTimeout,
      onFlush: (payload) => flushes.push({ at: clock, payload }),
    });

    // 1. Quiet debounce: updates at t=0, t=400, t=800 -> single flush at t=1800 with payload "v3".
    batcher.schedule("v1");
    advanceBy(400);
    batcher.schedule("v2");
    advanceBy(400);
    batcher.schedule("v3");
    advanceBy(999);
    assert.equal(flushes.length, 0);
    advanceBy(1);
    assert.deepEqual(flushes, [{ at: 1_800, payload: "v3" }]);

    // 2. Max-wait cap: continuous updates every 600ms -> forced flush at +3000ms (t=4800).
    flushes.length = 0;
    const start = clock;
    batcher.schedule("burst-0");
    for (let step = 1; step <= 5; step += 1) {
      advanceBy(600);
      if (step < 5) batcher.schedule(`burst-${step}`);
    }
    assert.equal(flushes.length, 1);
    assert.equal(flushes[0].at, start + 3_000);
    assert.equal(flushes[0].payload, "burst-4");

    // 3. flushNow() flushes immediately and cancels pending timers.
    flushes.length = 0;
    batcher.schedule("pending-1");
    advanceBy(200);
    batcher.flushNow();
    assert.equal(flushes.length, 1);
    assert.equal(flushes[0].payload, "pending-1");
    assert.equal(timers.size, 0);
    advanceBy(5_000);
    assert.equal(flushes.length, 1);

    // 4. deferUpload: false flushes immediately and cancels pending timer.
    flushes.length = 0;
    batcher.schedule("deferred-old");
    batcher.schedule("urgent-usage", { deferUpload: false });
    assert.equal(flushes.length, 1);
    assert.equal(flushes[0].payload, "urgent-usage");
    assert.equal(timers.size, 0);
  });
});

describe("buildPassiveSafeEnv (--passive-only hard safety contract)", () => {
  it("preview, --dry-run, and passive snapshots never ask a provider, even with credentials and active settings", async t => {
    const home = await makeTempDir();
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = {
      HOME: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
      KIMI_CODE_API_KEY: "fixture", USAGE_HUB_CLAUDE_BIN: "forbidden",
      USAGE_HUB_GROK_BIN: "forbidden", USAGE_HUB_AGY_BIN: "forbidden",
      USAGE_HUB_CLAUDE_OAUTH_USAGE: "1", OPENROUTER_API_KEY: "fixture",
      BURNRINGS_AGENT_PASSIVE_ONLY: "false", BURNRINGS_AGENT_HUB: "https://example.invalid",
    };
    await mkdir(env.CODEX_HOME);
    await writeFile(join(env.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture" } }));
    await mkdir(join(home, ".usage-hub"));
    await writeFile(join(home, ".usage-hub", "antigravity-quota.json"), JSON.stringify({
      version: 1, capturedAt: Date.now() - 1000,
      limits: { gemini_weekly: { remaining: 0.5, resetMs: Date.now() + 600000 } },
    }));
    const calls = [];
    t.mock.method(globalThis, "fetch", async url => { calls.push(String(url)); return Response.json({}); });
    for (const adapter of providerAdapters.filter(a => !a.localOnly)) {
      t.mock.method(adapter, "collect", async () => { calls.push(adapter.id); return {}; });
    }
    for (const args of [["preview"], ["run", "--dry-run", "--passive-only=false"]]) {
      const stdout = createMemoryStream();
      const code = await runAgentCommand(args, { env, stdout, stderr: createMemoryStream() });
      assert.equal(code, 0);
      const report = JSON.parse(stdout.text());
      assert.equal(report.passiveOnly, true);
      assert.deepEqual(report.limits.map(row => row.provider), ["antigravity"]);
      assert.doesNotMatch(stdout.text(), /fixture|forbidden/);
    }
    const passive = await buildAgentSnapshot({ env, passiveOnly: true, clients: [] });
    assert.equal(passive.limits[0].windows[0].usedPercent, 50);
    const desktop = { sources: { codex: { mode: "on", method: "active" }, claude: { mode: "on", method: "hybrid" } } };
    await collectLocalProviders(env, { passiveOnly: true, force: true, desktop, quiet: true });
    assert.deepEqual(calls, []);
    assert.deepEqual(await readdir(join(home, ".usage-hub")), ["antigravity-quota.json"]);
  });

  it("an active quota allowlist takes effect before discovery and API dispatch", async t => {
    const home = await makeTempDir();
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, KIMI_CODE_HOME: home, KIMI_CODE_API_KEY: "test" };
    await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture" } }));
    const calls = [];
    t.mock.method(globalThis, "fetch", async url => {
      calls.push(new URL(url).hostname);
      return Response.json({ usage: { used: 15, limit: 100 } });
    });
    const off = t.mock.method(providerAdapters.find(a => a.id === "codex"), "configured", () => true);
    const options = { env, clients: [], passiveOnly: false };
    const result = await buildAgentSnapshot({ ...options, limitProviders: ["kimi"] });
    assert.deepEqual(result.limits.map(row => row.provider), ["kimi"]);
    assert.deepEqual(calls, ["api.kimi.com"]);
    assert.equal(off.mock.callCount(), 0);
    await buildAgentSnapshot({ ...options, limitProviders: [] });
    await buildAgentSnapshot({ ...options, limitProviders: ["unknown"] });
    await buildAgentSnapshot({ ...options, limits: false });
    assert.deepEqual(calls, ["api.kimi.com"]);
    assert.equal(off.mock.callCount(), 0);
  });

  it("rejects cleartext remote transport and timers that Node would turn into a busy loop", () => {
    assert.throws(() => resolveHubEndpoint("http://outside.invalid", "/api/fleet/ingest"), /HTTPS/);
    assert.ok(parseAgentArgs(["run", "--interval", "2147483648"]).error);
    assert.ok(parseAgentArgs(["run", "--device", "--passive-only"]).error);
  });

  it("strips all active Claude Code / Volcengine / Minimax probes under --passive-only and --limits=false", () => {
    const hostileEnv = {
      HOME: "/Users/gary",
      USAGE_HUB_CLAUDE_OAUTH_USAGE: "1",
      USAGE_HUB_CLAUDE_BIN: "/usr/local/bin/claude",
      USAGE_HUB_CLAUDE_SIGNIN_DIR: "/Users/gary/.claude-signin",
      CLAUDE_WEB_COOKIE: "sessionKey=sk-ant-sid01-secret",
      VOLCENGINE_ALLOW_ACTIVE_PROBE: "1",
      MINIMAX_ALLOW_MCODE_RENEW: "1",
      USAGE_HUB_DISABLE_PROVIDERS: "grok",
    };

    const passiveEnv = buildPassiveSafeEnv(hostileEnv, { passiveOnly: true });
    assert.equal(passiveEnv.USAGE_HUB_CLAUDE_OAUTH_USAGE, "0");
    assert.equal("USAGE_HUB_CLAUDE_BIN" in passiveEnv, false);
    assert.equal("USAGE_HUB_CLAUDE_SIGNIN_DIR" in passiveEnv, false);
    assert.equal("CLAUDE_WEB_COOKIE" in passiveEnv, false);
    assert.equal(passiveEnv.USAGE_HUB_DISABLE_ACTIVE_PROBES, "1");
    assert.equal(passiveEnv.VOLCENGINE_ALLOW_ACTIVE_PROBE, "0");
    assert.equal(passiveEnv.MINIMAX_ALLOW_MCODE_RENEW, "0");
    assert.deepEqual(passiveEnv.USAGE_HUB_DISABLE_PROVIDERS.split(","), ["grok", "claude", "claude-fable"]);
    // Real BurnRings check: active Claude account usage is 100% disabled!
    assert.equal(claudeAccountUsageEnabled(passiveEnv), false);
    // Caller env was NOT mutated!
    assert.equal(hostileEnv.USAGE_HUB_CLAUDE_BIN, "/usr/local/bin/claude");

    // When purely local read-only USAGE_HUB_CLAUDE_QUOTA_FILE is explicitly set,
    // active probes remain stripped while claude is NOT added to USAGE_HUB_DISABLE_PROVIDERS.
    const withQuotaFile = buildPassiveSafeEnv(
      { ...hostileEnv, USAGE_HUB_CLAUDE_QUOTA_FILE: "/tmp/claude-statusline-quota.json" },
      { passiveOnly: true },
    );
    assert.equal(withQuotaFile.USAGE_HUB_CLAUDE_OAUTH_USAGE, "0");
    assert.equal("USAGE_HUB_CLAUDE_BIN" in withQuotaFile, false);
    assert.equal(withQuotaFile.USAGE_HUB_CLAUDE_QUOTA_FILE, "/tmp/claude-statusline-quota.json");
    assert.equal(withQuotaFile.USAGE_HUB_DISABLE_PROVIDERS, "grok");
    assert.equal(claudeAccountUsageEnabled(withQuotaFile), false);

    // Also enforced whenever limits === false (even if passiveOnly is false).
    const noLimitsEnv = buildPassiveSafeEnv(hostileEnv, { passiveOnly: false, limits: false });
    assert.equal(noLimitsEnv.USAGE_HUB_CLAUDE_OAUTH_USAGE, "0");
    assert.equal("USAGE_HUB_CLAUDE_BIN" in noLimitsEnv, false);
    assert.equal(noLimitsEnv.USAGE_HUB_DISABLE_ACTIVE_PROBES, "1");
    assert.equal(noLimitsEnv.VOLCENGINE_ALLOW_ACTIVE_PROBE, "0");
    assert.equal(noLimitsEnv.MINIMAX_ALLOW_MCODE_RENEW, "0");
    assert.equal(claudeAccountUsageEnabled(noLimitsEnv), false);
  });
});

describe("parseAgentArgs, precedence, preview dry-run, and graceful signal handling", () => {
  it("parses subcommands, aliases, booleans, CSV lists, and rejects invalid arguments", () => {
    const p1 = parseAgentArgs([
      "run",
      "--hub", "http://127.0.0.1:4317",
      "--secret=s3cr3t",
      "--device", "mac-mini",
      "--clients=claude,codex",
      "--interval", "120000",
      "--watch=false",
      "--limits=false",
      "--limit-providers=",
      "--passive-only",
      "--sync-session-titles=true",
    ]);
    assert.equal(p1.error, null);
    assert.equal(p1.subcommand, "run");
    assert.equal(p1.flags.hubUrl, "http://127.0.0.1:4317");
    assert.equal(p1.flags.secret, "s3cr3t");
    assert.equal(p1.flags.deviceId, "mac-mini");
    assert.deepEqual(p1.flags.clients, ["claude", "codex"]);
    assert.equal(p1.flags.intervalMs, 120_000);
    assert.equal(p1.flags.watch, false);
    assert.equal(p1.flags.limits, false);
    assert.deepEqual(p1.flags.limitProviders, []);
    assert.equal(p1.flags.passiveOnly, true);
    assert.equal(p1.flags.syncSessionTitles, true);

    assert.equal(parseAgentArgs(["--dry-run"]).subcommand, "preview");
    assert.equal(parseAgentArgs(["--once"]).subcommand, "once");
    assert.equal(parseAgentArgs(["run", "--dry-run"]).subcommand, "preview");
    assert.ok(parseAgentArgs(["unknown-sub"]).error);
    assert.ok(parseAgentArgs(["run", "--interval", "50"]).error);
    assert.ok(parseAgentArgs(["run", "--limits=maybe"]).error);
  });

  it("enforces CLI > ENV > agent-config.json (0600) > defaults precedence", async () => {
    const dir = await makeTempDir("burnrings-cfg-");
    try {
      const configPath = join(dir, "agent-config.json");
      await saveAgentConfigFile(configPath, {
        hubUrl: "http://from-file:4317",
        secret: "file-secret",
        deviceId: "file-device",
        intervalMs: 180_000,
        passiveOnly: true,
      });
      const info = await stat(configPath);
      assert.equal(info.mode & 0o777, 0o600);

      const env = {
        BURNRINGS_AGENT_DATA_DIR: dir,
        BURNRINGS_AGENT_HUB: "http://from-env:4317",
        BURNRINGS_AGENT_DEVICE: "env-device",
      };
      const parsed = parseAgentArgs(["once", "--hub", "http://from-cli:4317"]);
      const resolved = await resolveAgentConfig(parsed.flags, env);

      assert.equal(resolved.hubUrl, "http://from-cli:4317"); // CLI wins over ENV & file
      assert.equal(resolved.deviceId, "env-device"); // ENV wins over file
      assert.equal(resolved.secret, ""); // the file's secret belongs to a different Hub
      assert.equal((await resolveAgentConfig({}, { BURNRINGS_AGENT_DATA_DIR: dir })).secret, "file-secret");
      assert.equal(resolved.intervalMs, 180_000); // file wins over default
      assert.equal(resolved.passiveOnly, true); // file wins over default
      assert.equal(resolved.watch, true); // default
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preview outputs ONLY valid JSON to stdout with zero uploads and zero disk state writes", async () => {
    const dir = await makeTempDir("burnrings-preview-");
    try {
      const stdout = createMemoryStream();
      const stderr = createMemoryStream();
      let uploadCalled = false;
      let lockCalled = false;

      const exitCode = await runAgentCommand(
        ["preview", "--data-dir", dir, "--device", "mini-preview", "--passive-only", "--limits=false"],
        {
          stdout,
          stderr,
          now: () => Date.parse("2026-12-27T18:00:00.000Z"),
          acquireLock: () => {
            lockCalled = true;
            throw new Error("preview must not acquire lock");
          },
          uploadSnapshot: async () => {
            uploadCalled = true;
            throw new Error("preview must not upload");
          },
          buildSnapshot: (opts) =>
            buildAgentSnapshot({
              ...opts,
              scanClient: async (client) => {
                if (client !== "claude") return { rows: [] };
                return {
                  rows: [
                    {
                      date: "2026-12-27",
                      source: "claude",
                      key: "a".repeat(32),
                      model: "claude-sonnet-4-6",
                      total: 10_000,
                      cache: 2_000,
                      output: 1_000,
                      write: 0,
                    },
                  ],
                };
              },
              collectLimits: async () => {
                throw new Error("limits=false must not invoke collectLimits");
              },
            }),
        },
      );

      assert.equal(exitCode, 0);
      assert.equal(uploadCalled, false);
      assert.equal(lockCalled, false);
      assert.equal(existsSync(join(dir, COLLECTOR_LOCK_FILENAME)), false);

      // stdout MUST be strictly valid JSON!
      const parsed = JSON.parse(stdout.text());
      assert.equal(parsed.deviceId, "mini-preview");
      assert.equal(parsed.passiveOnly, true);
      assert.deepEqual(parsed.limits, []);
      assert.equal(parsed.periods.today.totalTokens, 10_000);
      assert.equal(parsed.periods.allTime.totalTokens, 10_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses non-TTY setup and shuts down daemon cleanly on SIGTERM releasing SQLite lock", async () => {
    const dir = await makeTempDir("burnrings-run-");
    try {
      const setupStderr = createMemoryStream();
      const setupCode = await runAgentCommand(["setup", "--data-dir", dir], {
        stdin: Object.assign(new PassThrough(), { isTTY: false }),
        stdout: createMemoryStream(false),
        stderr: setupStderr,
      });
      assert.equal(setupCode, 1);
      assert.match(setupStderr.text(), /interactive TTY/i);

      const signalBus = new EventEmitter();
      const uploaded = [];
      const stderr = createMemoryStream();
      let readyHandles = null;

      const daemonPromise = runAgentCommand(
        ["run", "--hub", "http://127.0.0.1:4317", "--device", "mini-daemon", "--data-dir", dir, "--no-watch", "--passive-only"],
        {
          stderr,
          signalTarget: signalBus,
          buildSnapshot: async (opts) => makeValidPayload({ deviceId: opts.deviceId }),
          uploadSnapshot: async (snapshot) => {
            uploaded.push(snapshot);
            return { ok: true, fleetDevices: 1 };
          },
          onReady: (handles) => {
            readyHandles = handles;
            // Confirm lock is currently held by agent while daemon is running!
            const busyProbe = acquireCollectorLock({ dir, role: "desktop" });
            assert.equal(busyProbe.acquired, false);
            assert.equal(busyProbe.owner, "agent");
            // Send SIGTERM to trigger clean exit 0.
            signalBus.emit("SIGTERM");
          },
        },
      );

      const exitCode = await daemonPromise;
      assert.equal(exitCode, 0);
      assert.ok(readyHandles);
      assert.equal(uploaded.length, 1);

      // Lock file still exists and is now released so desktop can acquire it!
      assert.equal(existsSync(join(dir, COLLECTOR_LOCK_FILENAME)), true);
      const desktopAfter = acquireCollectorLock({ dir, role: "desktop" });
      assert.equal(desktopAfter.acquired, true);
      desktopAfter.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("createFleetHubStore + handleFleetHubRequest (auth, 2 MiB body cap, session-title stripping)", () => {
  it("projects only fresh, enabled quota windows and sanitized balances, with separate device identities", () => {
    const store = createFleetHubStore();
    const now = Date.now();
    const updatedAt = new Date(now - 5000).toISOString();
    const active = { id: "weekly", usedPercent: 40, resetsAt: new Date(now + 60000).toISOString() };
    const expired = { id: "five_hour", usedPercent: 2, resetsAt: updatedAt };
    for (const deviceId of ["desk", "studio"]) {
      store.ingest(makeValidPayload({ deviceId, updatedAt, limits: [
        { provider: "codex", status: "ready", updatedAt, windows: [expired, active] },
        { provider: "deepseek", status: "ready", updatedAt, billing: "prepaid", windows: [],
          balance: { label: "Balance", value: 4.5, unit: "USD", unrelated: "omit-me" } },
        { provider: "kimi", status: "ready", windows: [active] },
        { provider: "grok", status: "ready", windows: [active], updatedAt: new Date(now + 120000).toISOString() },
      ] }), now);
    }
    const base = [{ id: "codex", name: "local" }];
    const all = store.withAgentQuotas(base, now);
    assert.equal(all.length, 5);
    assert.equal(new Set(all.map(card => card.id)).size, all.length);
    assert.equal(base.length, 1);
    assert.equal(all[0], base[0]);
    assert.deepEqual(all[1].windows.map(window => window.id), ["weekly"]);
    assert.deepEqual(all[2].balance, { label: "Balance", value: 4.5, unit: "USD" });
    assert.equal(all[2].billing, "prepaid");
    assert.doesNotMatch(JSON.stringify(store.getSummary(now)), /omit-me/);
    assert.deepEqual(store.withAgentQuotas(base, now + 610000), base);
    const desktop = { sources: { codex: { mode: "off" }, deepseek: { mode: "off" } } };
    assert.deepEqual(store.withAgentQuotas(base, now, desktop), base);
  });

  it("enforces Bearer auth, 2 MiB max body, strict schema validation, and session-title privacy", async () => {
    const fixedNow = Date.parse("2026-12-27T18:05:00.000Z");
    const store = createFleetHubStore({ staleAfterMs: 600_000, syncSessionTitles: false });
    const secret = "top-secret-fleet-token-42";
    const allowedOrigins = new Set(["http://localhost:3000"]);

    const server = createServer(async (req, res) => {
      const handled = await handleFleetHubRequest(req, res, {
        store,
        secret,
        allowedOrigins,
        now: () => fixedNow,
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Missing Bearer token -> 401
      const noAuth = await fetch(`${baseUrl}/api/fleet/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeValidPayload()),
      });
      assert.equal(noAuth.status, 401);

      // 2. Wrong Bearer token -> 401
      const badAuth = await fetch(`${baseUrl}/api/fleet/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify(makeValidPayload()),
      });
      assert.equal(badAuth.status, 401);
      const fromBrowser = await fetch(`${baseUrl}/api/fleet/ingest`, {
        method: "POST",
        headers: { Origin: "http://localhost:3000", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(makeValidPayload()),
      });
      assert.equal(fromBrowser.status, 403);

      // 3. Invalid JSON -> 400
      const badJson = await fetch(`${baseUrl}/api/fleet/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secret}`,
        },
        body: "{not-json",
      });
      assert.equal(badJson.status, 400);

      // 4. Schema violation (missing required fields) -> 400
      const badSchema = await fetch(`${baseUrl}/api/fleet/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({ deviceId: "mac-mini" }),
      });
      assert.equal(badSchema.status, 400);

      // 5a. Declared Content-Length > 2 MiB -> 413
      const declaredTooLarge = await new Promise((resolve, reject) => {
        const req = httpRequest(
          `${baseUrl}/api/fleet/ingest`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${secret}`,
              "Content-Length": String(MAX_FLEET_INGEST_BYTES + 128),
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", (err) => {
          // Server closes connection immediately after sending 413.
          if (err.code !== "EPIPE" && err.code !== "ECONNRESET") reject(err);
        });
        req.end();
      });
      assert.equal(declaredTooLarge, 413);

      // 5b. Streaming body (no Content-Length) exceeding 2 MiB -> 413
      const oversizedStreamReq = Object.assign(new PassThrough(), {
        method: "POST",
        url: "/api/fleet/ingest",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${secret}`,
        },
        socket: { remoteAddress: "127.0.0.1" },
      });
      oversizedStreamReq.end(Buffer.alloc(MAX_FLEET_INGEST_BYTES + 64, 0x61));
      let streamStatus = null;
      const streamRes = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeHead(code) {
          streamStatus = code;
          this.headersSent = true;
        },
        end() {
          this.writableEnded = true;
        },
      };
      await handleFleetHubRequest(oversizedStreamReq, streamRes, {
        store,
        secret,
        allowedOrigins,
        now: () => fixedNow,
      });
      assert.equal(streamStatus, 413);

      // 6. Valid ingest with session titles -> titles MUST be stripped because Hub syncSessionTitles=false!
      const payloadWithTitles = makeValidPayload({
        syncSessionTitles: true,
        periods: {
          ...makeValidPayload().periods,
          today: {
            ...makeValidPayload().periods.today,
            sessions: [{ id: "s1", title: "Confidential Client M&A Strategy", tokens: 500 }],
          },
        },
        sessions: [{ id: "s1", sessionTitle: "Secret Prompt Title" }],
      });

      const okRes = await fetch(`${baseUrl}/api/fleet/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify(payloadWithTitles),
      });
      assert.equal(okRes.status, 200);
      const ack = await okRes.json();
      assert.equal(ack.ok, true);
      assert.equal(ack.deviceId, "mac-mini");
      assert.equal(ack.fleetDevices, 1);

      const stored = store.getDevice("mac-mini");
      assert.equal("title" in stored.periods.today.sessions[0], false);
      assert.equal("sessionTitle" in stored.sessions[0], false);

      // 7. GET /api/fleet/summary returns aggregated fleet & devices for allowed origin
      const summaryRes = await fetch(`${baseUrl}/api/fleet/summary`, {
        headers: { Origin: "http://localhost:3000" },
      });
      assert.equal(summaryRes.status, 200);
      assert.equal(summaryRes.headers.get("access-control-allow-origin"), "http://localhost:3000");
      const summary = await summaryRes.json();
      assert.equal(summary.fleet.today.totalTokens, 12_000);
      assert.equal(summary.devices.length, 1);
      assert.equal(summary.devices[0].deviceId, "mac-mini");

      // 8. Disallowed browser origin on summary -> 403
      const evilOriginRes = await fetch(`${baseUrl}/api/fleet/summary`, {
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(evilOriginRes.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 9. Session titles are preserved ONLY when BOTH Hub and device opt in.
    const optInStore = createFleetHubStore({ syncSessionTitles: true });
    optInStore.ingest(
      makeValidPayload({
        deviceId: "opt-in-mac",
        syncSessionTitles: true,
        sessions: [{ id: "s1", title: "Allowed Session Title" }],
      }),
      fixedNow,
    );
    assert.equal(optInStore.getDevice("opt-in-mac").sessions[0].title, "Allowed Session Title");

    optInStore.ingest(
      makeValidPayload({
        deviceId: "opt-out-mac",
        syncSessionTitles: false,
        sessions: [{ id: "s2", title: "Must Be Stripped" }],
      }),
      fixedNow,
    );
    assert.equal("title" in optInStore.getDevice("opt-out-mac").sessions[0], false);

    // 10. No secret configured -> remote peer rejected with 401!
    const fakeRemoteReq = Object.assign(new PassThrough(), {
      method: "POST",
      url: "/api/fleet/ingest",
      headers: { "content-type": "application/json" },
      socket: { remoteAddress: "100.64.0.12" },
    });
    fakeRemoteReq.end(JSON.stringify(makeValidPayload()));
    let remoteStatus = null;
    const fakeRes = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code) {
        remoteStatus = code;
        this.headersSent = true;
      },
      end() {
        this.writableEnded = true;
      },
    };
    const handled = await handleFleetHubRequest(fakeRemoteReq, fakeRes, {
      store: optInStore,
      secret: "",
    });
    assert.equal(handled, true);
    assert.equal(remoteStatus, 401);
  });

  it("end-to-end: agent doctor (read-only) and agent once upload cleanly to live Hub", async () => {
    const dir = await makeTempDir("burnrings-e2e-");
    const store = createFleetHubStore({ staleAfterMs: 600_000 });
    const secret = "e2e-shared-secret";
    const server = createServer(async (req, res) => {
      const handled = await handleFleetHubRequest(req, res, {
        store,
        secret,
        allowedOrigins: new Set(["http://localhost:3000"]),
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const hubUrl = `http://127.0.0.1:${port}`;

    try {
      // Hold desktop lock to prove `doctor` NEVER claims the collector lock.
      const desktopLock = acquireCollectorLock({ dir, role: "desktop" });
      assert.equal(desktopLock.acquired, true);

      const doctorOut = createMemoryStream();
      const doctorErr = createMemoryStream();
      const doctorCode = await runAgentCommand(
        ["doctor", "--hub", hubUrl, "--secret", secret, "--data-dir", dir, "--passive-only"],
        {
          stdout: doctorOut,
          stderr: doctorErr,
          env: {
            HOME: dir,
            USAGE_HUB_CLAUDE_BIN: "/usr/local/bin/claude",
            USAGE_HUB_CLAUDE_OAUTH_USAGE: "1",
          },
        },
      );
      assert.equal(doctorCode, 0);
      const report = JSON.parse(doctorOut.text());
      assert.equal(report.ok, true);
      assert.equal(report.hub.reachable, true);
      assert.equal(report.activeProbesDisabled, true);
      assert.equal(store.size, 0); // doctor never uploads!

      // `once` fails fast with COLLECTOR_BUSY while desktop holds lock.
      const busyErr = createMemoryStream();
      const busyCode = await runAgentCommand(
        ["once", "--hub", hubUrl, "--secret", secret, "--data-dir", dir, "--device", "mac-mini"],
        { stderr: busyErr },
      );
      assert.equal(busyCode, 1);
      assert.match(busyErr.text(), /COLLECTOR_BUSY/);

      desktopLock.release();

      // Now `once` succeeds and populates Hub summary!
      const onceErr = createMemoryStream();
      const onceCode = await runAgentCommand(
        ["once", "--hub", hubUrl, "--secret", secret, "--data-dir", dir, "--device", "mac-mini", "--passive-only"],
        {
          stderr: onceErr,
          buildSnapshot: async (opts) => makeValidPayload({ deviceId: opts.deviceId, hostname: "Mac-mini" }),
        },
      );
      assert.equal(onceCode, 0);
      assert.equal(store.size, 1);
      const summary = store.getSummary();
      assert.equal(summary.devices.length, 1);
      assert.equal(summary.fleet.today.totalTokens, 12_000);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
