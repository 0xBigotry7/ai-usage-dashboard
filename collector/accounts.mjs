import sources from "./desktop-sources.json" with { type: "json" };

// More than one account of a source on this Mac. Each extra account is signed
// in through its own copy of the official tool's configuration (a separate
// CLAUDE_CONFIG_DIR, CODEX_HOME or GROK_HOME) or has its own API key; the
// collector never signs in and never sees a credential. The source's own
// settings stay its default account, so nothing changes for anyone with one.
//
// An account is known by a short key chosen when it is added. History is kept
// under the key, not the alias, so an account can be renamed; a key should not
// be given to another account later. A card id is the source id, or
// `<source>--<key>` for an extra account. A hosted dashboard up to 0.10.2 keeps
// only 20 characters of an id: with the longest source id, four are left for the
// key.

// A non-serializable marker. Only a runtime discovery can set this flag.
export const discoveredCodex = Symbol("discoveredCodex");
const catalog = new Map(sources.map((source) => [source.id, source]));
const KEY = /^[a-z0-9]{1,4}$/;
// Kinds that describe the tool rather than whose account it is.
const SHARED_KINDS = new Set(["executable", "toggle"]);
// Claude Code keeps an account's sign-in and its logs in one folder, but the
// source has a setting for each: the command line reads one and the log
// reader the other. An account that gives one of them means both.
const CLAUDE_FOLDERS = ["CLAUDE_CONFIG_DIR", "USAGE_HUB_CLAUDE_SIGNIN_DIR"];
// Fable is read through the Claude sign-in, so it follows Claude's accounts.
const FOLLOWS = new Map([["claude-fable", "claude"]]);

export function accountOwner(id) {
  return FOLLOWS.get(id) ?? id;
}

export function splitAccountId(id) {
  const at = typeof id === "string" ? id.indexOf("--") : -1;
  return at <= 0 || at + 2 >= id.length
    ? { base: id, key: null }
    : { base: id.slice(0, at), key: id.slice(at + 2) };
}

// What names an account: a directory, a file or a key, never the executable.
function ownFields(id) {
  return (catalog.get(id)?.fields ?? []).filter(({ kind }) => !SHARED_KINDS.has(kind)).map(({ key }) => key);
}

function given(value) {
  return typeof value === "string" && value.trim() !== "";
}

// Whether the account says whose sign-in or key to use. A file of saved
// readings does not: a query made for such an account would be answered for
// the default one.
function canQuery(id, values) {
  return (catalog.get(id)?.fields ?? []).some(({ key, kind }) =>
    !SHARED_KINDS.has(kind) && kind !== "file" && given(values[key]));
}

function accountValues(owner, entry) {
  const values = entry.values && typeof entry.values === "object" ? { ...entry.values } : {};
  if (owner === "claude") {
    const folder = CLAUDE_FOLDERS.map((key) => values[key]).find(given);
    for (const key of CLAUDE_FOLDERS) if (folder && !given(values[key])) values[key] = folder;
  }
  return values;
}

function alias(value) {
  return typeof value === "string"
    ? value.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").trim().replace(/\s+/g, " ").slice(0, 18)
    : "";
}

// The default account's display name, shown once a source has more than one.
export function defaultAlias(id, desktop) {
  return alias(desktop?.sources?.[accountOwner(id)]?.alias);
}

// The source's further accounts on this Mac. An entry that comes from
// elsewhere, or that names nothing of its own, is left out: read here, it
// would show the default account a second time.
export function extraAccounts(id, desktop) {
  const owner = accountOwner(id);
  const list = desktop?.sources?.[owner]?.accounts;
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const accounts = [];
  for (const entry of list) {
    if (!entry || typeof entry.key !== "string" || !KEY.test(entry.key) || seen.has(entry.key)) continue;
    if ((entry.from ?? "local") !== "local") continue;
    const values = accountValues(owner, entry);
    if (!ownFields(owner).some((key) => given(values[key]))) continue;
    seen.add(entry.key);
    accounts.push({
      key: entry.key,
      // The default account is number 1.
      number: accounts.length + 2,
      alias: alias(entry.alias),
      method: entry[discoveredCodex] ? "passive" : entry.method,
      ...(entry[discoveredCodex] ? { [discoveredCodex]: true } : {}),
      values,
      publish: !entry[discoveredCodex] && entry.publish === true,
    });
  }
  return accounts;
}

// Settings for one extra account: the source's own, with everything that
// names an account (a directory, a file, a key) taken from the account alone.
// The owner gets the method too, since Fable is off where Claude is not to
// be queried.
export function accountSettings(id, account, desktop) {
  if (typeof id !== "string" || !id) return desktop;
  const owner = accountOwner(id);
  const record = desktop?.sources?.[id] ?? {};
  const ownValues = account?.values && typeof account.values === "object" ? account.values : {};
  const values = {};
  for (const { key, kind } of catalog.get(id)?.fields ?? []) {
    const shared = SHARED_KINDS.has(kind) && !account?.[discoveredCodex];
    const value = shared ? record.values?.[key] : ownValues[key];
    if (given(value)) values[key] = value;
  }
  const method = canQuery(owner, ownValues)
    ? account?.method ?? desktop?.sources?.[owner]?.method ?? "default"
    : "passive";
  const sources = { ...desktop?.sources };
  sources[owner] = { ...sources[owner], method };
  sources[id] = { mode: "on", method, values };
  return { ...desktop, sources };
}

// The collector's own environment, minus what would point an extra account
// at the default account's sign-in, files or key. A follower such as Fable
// also gets the owner's account folders that its own settings do not list.
export function accountEnvironment(id, env, account) {
  const result = { ...env };
  if (id === "codex" && account?.[discoveredCodex]) {
    result[discoveredCodex] = true;
    delete result.USAGE_HUB_CODEX_BIN;
    delete result.USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY;
  }
  const owner = accountOwner(id);
  // A Kimi API key does not name a local CLI profile, including for the
  // month view which selects accounts by their explicit log directory.
  if (owner === "kimi") delete result.KIMI_CODE_HOME;
  for (const key of new Set([...ownFields(id), ...ownFields(owner)])) delete result[key];
  if (owner !== id) {
    for (const key of ownFields(owner)) {
      const value = account?.values?.[key];
      if (!ownFields(id).includes(key) && given(value)) result[key] = value.trim();
    }
  }
  return result;
}

// Tells a card apart from the source's other accounts. Its name ends in what
// the user calls the account or, failing that, in its number, which reads the
// same in every language. `sourceName` keeps the name without either.
export function withAccount(provider, number, alias) {
  return {
    ...provider,
    name: alias ? `${provider.name} · ${alias}` : `${provider.name} #${number}`,
    sourceName: provider.name,
    accountNumber: number,
    ...(alias ? { accountAlias: alias } : {}),
  };
}

export function asAccountCard(provider, account) {
  return withAccount({
    ...provider,
    id: `${provider.id}--${account.key}`,
    accountKey: account.key,
    ...(account.publish ? { accountPublish: true } : {}),
  }, account.number, account.alias);
}
