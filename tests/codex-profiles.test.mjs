import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountEnvironment, accountSettings, discoveredCodex, extraAccounts } from "../collector/accounts.mjs";
import { withLocalCodexProfiles } from "../collector/codex-profiles.mjs";
import { sourceConfiguration } from "../collector/desktop-preferences.mjs";

async function fixture(t) {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "burnrings-profiles-")));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const HOME = join(tmp, "home");
  await mkdir(HOME);
  async function profile(name, marker = "auth.json", logs = "sessions") {
    const folder = join(HOME, name);
    await mkdir(logs ? join(folder, logs) : folder, { recursive: true });
    if (marker) await writeFile(join(folder, marker), "not a credential or configuration");
    return folder;
  }
  return { tmp, HOME, profile };
}

test("conventional independent homes become anonymous local-only passive accounts", async t => {
  const { HOME, profile } = await fixture(t);
  await profile(".codex");
  const roots = [
    await profile(".codex-work"),
    await profile(".codex_other", "config.toml", "archived_sessions"),
    await profile(".codex/profiles/B"),
    await profile(".codex/accounts/A"),
    await profile(".codex-homes/account@example.test"),
  ];
  const values = { USAGE_HUB_CODEX_BIN: join(HOME, "desktop-cli") };
  const original = { sources: { codex: { mode: "on", method: "active", alias: "Main", values }, kimi: { mode: "off" } } };
  const env = {
    HOME, CODEX_HOME: join(HOME, ".codex"), USAGE_HUB_PROVIDERS: "kimi; CoDeX",
    USAGE_HUB_CODEX_BIN: join(HOME, "environment-cli"), USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY: "100",
  };
  const desktop = await withLocalCodexProfiles(original, env);
  assert.equal(original.sources.codex.accounts, undefined);
  assert.equal(desktop.sources.codex.alias, "Main");
  assert.equal(desktop.sources.kimi, original.sources.kimi);
  const accounts = extraAccounts("codex", desktop);
  assert.deepEqual(accounts.map(account => account.values.CODEX_HOME), roots.sort());
  assert.equal(new Set(accounts.map(account => account.key)).size, roots.length);
  for (const account of accounts) {
    assert.match(account.key, /^[a-z0-9]{4}$/);
    assert.equal(account.alias, "");
    assert.equal(account[discoveredCodex], true);
    assert.equal(account.publish, false);
    const config = sourceConfiguration("codex", accountSettings("codex", account, desktop),
      accountEnvironment("codex", env, account));
    assert.equal(config.method, "passive");
    assert.equal(config.env[discoveredCodex], true);
    assert.equal(config.env.CODEX_HOME, account.values.CODEX_HOME);
    assert.equal(config.env.USAGE_HUB_CODEX_BIN, undefined);
    assert.equal(config.env.USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY, undefined);
  }
  assert.deepEqual(await withLocalCodexProfiles(desktop, env), desktop);
  assert.deepEqual(await withLocalCodexProfiles(original, env), desktop);
});

test("an alias above HOME keeps canonical paths, stable keys and manual account precedence", async t => {
  const { HOME, tmp, profile } = await fixture(t);
  const first = await profile(".codex-personal");
  const second = await profile(".codex-work");
  const parentAlias = join(tmp, "parent-alias");
  await symlink(tmp, parentAlias);
  const alias = join(parentAlias, "home");
  const direct = await withLocalCodexProfiles({}, { HOME });
  const indirect = await withLocalCodexProfiles({}, { HOME: alias, CODEX_HOME: join(HOME, ".codex") });
  assert.deepEqual(indirect, direct);
  assert.deepEqual(extraAccounts("codex", indirect).map(a => a.values.CODEX_HOME), [first, second]);
  const manual = { key: "own", values: { CODEX_HOME: join(alias, ".codex-work") } };
  const settings = { sources: { codex: { accounts: [manual] } } };
  const accounts = (await withLocalCodexProfiles(settings, { HOME: alias })).sources.codex.accounts;
  assert.deepEqual(accounts, [manual, direct.sources.codex.accounts[0]]);
  if (process.platform === "darwin" && HOME.startsWith("/private/tmp/")) {
    const short = HOME.slice("/private".length);
    const usingShort = await withLocalCodexProfiles({}, { HOME: short });
    assert.deepEqual(usingShort, direct);
    const shortManual = { ...manual, values: { CODEX_HOME: join(short, ".codex-work") } };
    const desktop = { sources: { codex: { accounts: [shortManual] } } };
    const updated = await withLocalCodexProfiles(desktop, { HOME, CODEX_HOME: join(short, ".codex") });
    assert.deepEqual(updated.sources.codex.accounts, [shortManual, direct.sources.codex.accounts[0]]);
  }
});

test("manual accounts own their roots, log directories and keys, including aliases", async t => {
  const { HOME, profile } = await fixture(t);
  const configured = await profile(".codex-manual");
  const alias = await profile(".codex-aliased");
  const shared = await profile(".codex-shared");
  const primaryShared = await profile(".codex-shared-main");
  const other = await profile(".codex-other");
  const first = await withLocalCodexProfiles({}, { HOME });
  const collision = first.sources.codex.accounts.find(a => a.values.CODEX_HOME === other).key;
  await symlink(alias, join(HOME, "shortcut"));
  await mkdir(join(HOME, "manual"));
  await symlink(join(shared, "sessions"), join(HOME, "manual", "archived_sessions"));
  await mkdir(join(HOME, ".codex"));
  await symlink(join(primaryShared, "sessions"), join(HOME, ".codex", "sessions"));
  const manual = [
    { key: collision, method: "active", publish: true, values: { CODEX_HOME: configured + "/" } },
    { key: "b", values: { CODEX_HOME: join(HOME, "shortcut") } },
    { key: "c", values: { CODEX_HOME: join(HOME, "manual") } },
  ];
  const settings = { sources: { codex: { accounts: manual } } };
  const updated = await withLocalCodexProfiles(settings, { HOME });
  const accounts = updated.sources.codex.accounts;
  assert.deepEqual(accounts.slice(0, 3), manual);
  assert.equal(accounts.length, 4);
  assert.equal(accounts.at(-1).values.CODEX_HOME, other);
  assert.notEqual(accounts.at(-1).key, collision);
  assert.deepEqual(await withLocalCodexProfiles(settings, { HOME }), updated);
});

test("skip backups, partial or unrecognized homes and linked parents, markers and log roots", async t => {
  const { HOME, tmp, profile } = await fixture(t);
  for (const name of [".codex-bak", ".codex-work.old", ".codex-work-backup-1", ".codex_临时",
    ".codex-homes/.hidden", ".codex-homes/tmp", ".codex/profiles/work-copy", ".codex-other副本",
    "projects/.codex-elsewhere", ".codex-homes/nested/account", ".codex-20261230"]) await profile(name);
  await profile(".codex-no-auth", null);
  await profile(".codex-no-logs", "config.toml", null);
  const outside = await profile("../outside/profile");
  await symlink(outside, join(HOME, ".codex-shortcut"));
  await symlink(join(tmp, "outside"), join(HOME, ".codex", "accounts"));
  await symlink(join(outside, "auth.json"), join(await profile(".codex-linked", "config.toml"), "auth.json"));
  await symlink(join(outside, "sessions"), join(await profile(".codex-logs"), "archived_sessions"));
  const settings = { sources: {} };
  assert.equal(await withLocalCodexProfiles(settings, { HOME }), settings);
  await symlink(HOME, join(tmp, "shortcut"));
  assert.equal(await withLocalCodexProfiles(settings, { HOME: join(tmp, "shortcut") }), settings);
});

test("opt-outs, invalid modes and an explicitly isolated primary never extend collection", async t => {
  const { HOME, profile } = await fixture(t);
  const root = await profile(".codex-work");
  const settings = { sources: {} };
  for (const env of [
    {}, { HOME: "relative" }, { HOME, CODEX_HOME: root }, { HOME, USAGE_HUB_CODEX_DISCOVER_PROFILES: "0" },
    { HOME, USAGE_HUB_CODEX_LOG_ESTIMATE: " OFF " }, { HOME, USAGE_HUB_PROVIDERS: "kimi" },
    { HOME, USAGE_HUB_DISABLE_PROVIDERS: "kimi CODEX" },
  ]) assert.equal(await withLocalCodexProfiles(settings, env), settings);
  for (const codex of [
    { mode: "off" }, { mode: "invalid" }, { method: "invalid" },
    { mode: "on", values: { CODEX_HOME: root } },
  ]) {
    const explicit = { sources: { codex } };
    assert.equal(await withLocalCodexProfiles(explicit, { HOME }), explicit);
  }
  const previous = await withLocalCodexProfiles(settings, { HOME });
  const disabled = await withLocalCodexProfiles(previous, { HOME, USAGE_HUB_CODEX_DISCOVER_PROFILES: "0" });
  assert.equal(extraAccounts("codex", disabled).length, 0);
});

test("automatic discovery is bounded and a removed folder disappears on the next pass", async t => {
  const { HOME, profile } = await fixture(t);
  for (let i = 0; i < 12; i++) await profile(".codex-homes/account-" + i);
  const discovered = await withLocalCodexProfiles({}, { HOME });
  const accounts = extraAccounts("codex", discovered);
  assert.equal(accounts.length, 8);
  const gone = accounts[0].values.CODEX_HOME;
  await rm(gone, { recursive: true });
  const updated = await withLocalCodexProfiles(discovered, { HOME });
  const next = extraAccounts("codex", updated);
  assert.equal(next.length, 8);
  assert.ok(!next.some(account => account.values.CODEX_HOME === gone));
  assert.deepEqual(next.slice(0, 7).map(a => a.key), accounts.slice(1).map(a => a.key));
});
