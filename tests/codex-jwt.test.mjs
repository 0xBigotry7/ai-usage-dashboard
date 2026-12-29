import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  decodeJwtPayload,
  describeDurationAgo,
  jwtExpiresAtMs,
} from "../collector/jwt.mjs";
import { collectCodexUsage } from "../collector/providers/codex.mjs";

function encodeSegment(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function fakeJwt(claims) {
  const header = encodeSegment({ alg: "none", typ: "JWT" });
  const signature = Buffer.from("synthetic-signature").toString("base64url");
  return `${header}.${encodeSegment(claims)}.${signature}`;
}

function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(url, options);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

async function withCodexHome(authJson, run) {
  const codexHome = await mkdtemp(join(tmpdir(), "usage-codex-jwt-test-"));
  try {
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify(authJson),
      "utf8",
    );
    return await run({
      CODEX_HOME: codexHome,
      USAGE_HUB_CODEX_LOG_ESTIMATE: "off",
    });
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
}

test("decodeJwtPayload reads claims and rejects non-JWT input", () => {
  const claims = { exp: 1_700_000_000, sub: "user" };
  assert.deepEqual(decodeJwtPayload(fakeJwt(claims)), claims);
  assert.equal(decodeJwtPayload("not-a-jwt"), null);
  assert.equal(decodeJwtPayload("a.b"), null);
  assert.equal(decodeJwtPayload(".."), null);
  assert.equal(decodeJwtPayload(null), null);
  assert.equal(decodeJwtPayload(`x.${encodeSegment([1, 2])}.y`), null);
});

test("jwtExpiresAtMs converts exp to milliseconds and rejects junk", () => {
  assert.equal(jwtExpiresAtMs(fakeJwt({ exp: 1_700_000_000 })), 1_700_000_000_000);
  assert.equal(jwtExpiresAtMs(fakeJwt({ sub: "no-exp" })), null);
  assert.equal(jwtExpiresAtMs(fakeJwt({ exp: "soon" })), null);
  assert.equal(jwtExpiresAtMs(fakeJwt({ exp: 0 })), null);
  assert.equal(jwtExpiresAtMs("garbage"), null);
});

test("describeDurationAgo picks the granularity a login message needs", () => {
  assert.equal(describeDurationAgo(30 * 60 * 1000), "less than an hour ago");
  assert.equal(describeDurationAgo(90 * 60 * 1000), "1 hour ago");
  assert.equal(describeDurationAgo(26 * 3_600_000), "26 hours ago");
  assert.equal(describeDurationAgo(3 * 24 * 3_600_000 + 5_000), "3 days ago");
});

test("an expired codex JWT yields a precise message without a network call", async () => {
  const expiredAt = Math.floor(Date.now() / 1000) - 26 * 3600;
  const mock = mockFetch(() => {
    throw new Error("network must not be reached for an expired token");
  });
  try {
    const result = await withCodexHome(
      {
        tokens: {
          access_token: fakeJwt({ exp: expiredAt }),
          account_id: "synthetic-account",
        },
      },
      (env) => collectCodexUsage(env),
    );
    assert.equal(result.state, "needs_configuration");
    assert.equal(result.retryable, false);
    assert.equal(
      result.message,
      "The cached Codex access token expired 26 hours ago. Open Codex in this profile and refresh usage.",
    );
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("an unexpired codex JWT still reaches the usage endpoint", async () => {
  const validJwt = fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  const mock = mockFetch(() =>
    new Response(
      JSON.stringify({
        plan_type: "plus",
        rate_limit: {
          primary_window: {
            limit_window_seconds: 18_000,
            used_percent: 12.5,
            reset_at: Math.floor(Date.now() / 1000) + 600,
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  try {
    const result = await withCodexHome(
      { tokens: { access_token: validJwt, account_id: "synthetic-account" } },
      (env) => collectCodexUsage(env),
    );
    assert.equal(result.state, "ready");
    assert.equal(mock.calls.length, 1);
    assert.equal(
      mock.calls[0].options.headers.Authorization,
      `Bearer ${validJwt}`,
    );
  } finally {
    mock.restore();
  }
});

test("the Codex sign-in token is sent to OpenAI and nowhere else", async () => {
  const mock = mockFetch(() => new Response("{}", { status: 500 }));
  try {
    await withCodexHome(
      { tokens: { access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }) } },
      // The environment once chose the address, plain HTTP included.
      (env) => collectCodexUsage({ ...env, CODEX_USAGE_URL: "http://127.0.0.1:9/anywhere" }),
    );
    assert.deepEqual(mock.calls.map(({ url }) => new URL(url).origin), ["https://chatgpt.com"]);
  } finally {
    mock.restore();
  }
});

test("a Codex sign-in that cannot be used says why, and nothing from the file", async () => {
  const mock = mockFetch(() => {
    throw new Error("nothing is sent without a ChatGPT sign-in");
  });
  const message = async (authJson) => {
    const result = await withCodexHome(authJson, (env) => collectCodexUsage(env));
    assert.equal(result.state, "auth_error");
    // The user has to act; asking again in three seconds changes nothing.
    assert.equal(result.retryable, false);
    return result.message;
  };
  try {
    // Signed in with an API key: running codex again would not help.
    assert.match(await message({ OPENAI_API_KEY: "sk-synthetic", tokens: null }), /API key.*ChatGPT/);
    for (const empty of [null, [], {}, { tokens: {} }]) {
      assert.match(await message(empty), /not signed in/);
    }
    const never = await collectCodexUsage({ CODEX_HOME: join(tmpdir(), "usage-codex-never-installed"), USAGE_HUB_CODEX_LOG_ESTIMATE: "off" });
    assert.match(never.message, /not signed in/);

    // Damaged next to a token. The JSON parser's own message quotes the file
    // around the fault, and the card goes to the log and to cloud sync.
    const codexHome = await mkdtemp(join(tmpdir(), "usage-codex-jwt-test-"));
    try {
      await writeFile(join(codexHome, "auth.json"), '{"tokens":{"access_token": SEKRET-access-0123456789}}');
      const damaged = await collectCodexUsage({ CODEX_HOME: codexHome, USAGE_HUB_CODEX_LOG_ESTIMATE: "off" });
      assert.equal(damaged.state, "auth_error");
      assert.equal(damaged.retryable, false);
      assert.match(damaged.message, /damaged/);
      assert.doesNotMatch(JSON.stringify(damaged), /SEKRET|access_token|Unexpected token/);
    } finally {
      await rm(codexHome, { recursive: true, force: true });
    }
  } finally {
    mock.restore();
  }
});

test("an answer that is not Codex usage is an error, not a plan without limits", async () => {
  const signedIn = { tokens: { access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }) } };
  for (const answer of [{}, [], "ok", { code: 401, message: "invalid", data: null }]) {
    const mock = mockFetch(() => new Response(JSON.stringify(answer), { status: 200 }));
    try {
      const result = await withCodexHome(signedIn, (env) => collectCodexUsage(env));
      assert.equal(result.state, "error", JSON.stringify(answer));
    } finally {
      mock.restore();
    }
  }
});

test("a server-side 401 with an unexpired JWT keeps the generic sign-in message", async () => {
  const validJwt = fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  const mock = mockFetch(() =>
    new Response(JSON.stringify({ detail: "invalid" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    }),
  );
  try {
    const result = await withCodexHome(
      { tokens: { access_token: validJwt } },
      (env) => collectCodexUsage(env),
    );
    assert.equal(result.state, "auth_error");
    assert.match(result.message, /Codex sign-in has expired/);
  } finally {
    mock.restore();
  }
});

test("decodeJwtPayload, jwtExpiresAtMs and describeDurationAgo handle extreme inputs safely", () => {
  const hugePayload = "a".repeat(70 * 1024);
  assert.equal(decodeJwtPayload(`hdr.${hugePayload}.sig`), null);
  assert.equal(jwtExpiresAtMs(fakeJwt({ exp: 1e308 })), null);
  assert.equal(describeDurationAgo(Number.NaN), "recently");
  assert.equal(describeDurationAgo(Number.POSITIVE_INFINITY), "recently");
  assert.equal(describeDurationAgo(-5_000), "less than an hour ago");
});

test("malformed Codex access tokens and unreadable auth files never leak paths or call the network", async () => {
  const mock = mockFetch(() => {
    throw new Error("network must not be reached");
  });
  try {
    for (const badToken of ["token\nwith-newline", "token with spaces", "tok\u200ben", 12345]) {
      const result = await withCodexHome(
        { tokens: { access_token: badToken } },
        (env) => collectCodexUsage(env),
      );
      assert.equal(result.state, "auth_error");
      assert.equal(result.retryable, false);
      assert.match(result.message, /damaged|not signed in/i);
      assert.equal(mock.calls.length, 0);
    }

    // auth.json as a directory triggers EISDIR and must not leak its path on the card.
    const codexHome = await mkdtemp(join(tmpdir(), "usage-codex-eisdir-"));
    try {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(codexHome, "auth.json"));
      const result = await collectCodexUsage({
        CODEX_HOME: codexHome,
        USAGE_HUB_CODEX_LOG_ESTIMATE: "off",
      });
      assert.equal(result.state, "auth_error");
      assert.equal(result.retryable, false);
      assert.ok(!result.message.includes(codexHome), result.message);
    } finally {
      await rm(codexHome, { recursive: true, force: true });
    }
  } finally {
    mock.restore();
  }
});
