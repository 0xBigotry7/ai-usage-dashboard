import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { outboundSnapshot, withoutLocalDetails } from "../collector/outbound-snapshot.mjs";

test("paths and account addresses stay on this Mac, the rest of a message does not change", () => {
  const cases = {
    "Claude Code could not return usage: spawn /Users/someone/bin/claude ENOENT": "Claude Code could not return usage: spawn [path] ENOENT",
    'Run CLAUDE_CONFIG_DIR="/Users/someone/.usage-hub/claude-profile" claude': 'Run CLAUDE_CONFIG_DIR="[path]" claude',
    "Cannot open ~/.codex/auth.json: permission denied": "Cannot open [path]: permission denied",
    "agy usage failed: not signed in as someone@mail.example": "agy usage failed: not signed in as [account]",
    "C:\\Users\\someone\\agy.exe not found": "[path] not found",
    "cannot load file:///Users/someone/agy/index.js": "cannot load [path]",
    "claude not found in /usr/bin:/Users/someone/bin": "claude not found in [path]:[path]",
    "open /System/Volumes/Data/Users/someone/.codex: EPERM": "open [path]: EPERM",
    [`spawn ${homedir()}/bin/claude ENOENT`]: "spawn [path] ENOENT",
    // Not paths on a disk.
    "OpenRouter /api/v1/key": "OpenRouter /api/v1/key",
    "https://openrouter.ai/home/settings": "https://openrouter.ai/home/settings",
    "https://example.com/@someone/avatar.png": "https://example.com/@someone/avatar.png",
    "input/output tokens · 5h/7d": "input/output tokens · 5h/7d",
    "update with npm i -g @openai/codex@latest": "update with npm i -g @openai/codex@latest",
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(withoutLocalDetails(text), expected);

  // A home folder can have a space in its name, and nothing in the text says
  // where such a path ends. This one is known.
  assert.equal(withoutLocalDetails("spawn /Volumes/Some One/bin/claude ENOENT", "/Volumes/Some One"), "spawn [path] ENOENT");
});

test("a key or token quoted in an error does not leave this Mac", () => {
  const cases = {
    "codex: invalid api key sk-proj-FAKE0123456789abcdef": "codex: invalid api key [credential]",
    "rejected sk-ant-api03-FAKE_0123-456789": "rejected [credential]",
    "401 for Authorization: Bearer abcdef0123456789.xyz": "401 for Authorization: [credential]",
    "bad token ghp_FAKE0123456789abcdefFAKE and github_pat_11FAKE0123_456": "bad token [credential] and [credential]",
    "token eyJhbGciOiJub25lIn0.eyJleHAiOjE3MDAwMDAwMDB9.c2lnbmF0dXJl expired": "token [credential] expired",
    // Names and ids keep their shape.
    "gpt-6.2-sol · claude-fable-5-2 · task-ask-01": "gpt-6.2-sol · claude-fable-5-2 · task-ask-01",
    "Bearer token missing": "Bearer token missing",
    "codex-log-gpt-5-2-codex": "codex-log-gpt-5-2-codex",
  };
  for (const [text, sent] of Object.entries(cases)) assert.equal(withoutLocalDetails(text), sent);
});

test("a pushed snapshot has no host, account key or path in it, nested readings included", () => {
  const card = {
    id: "codex", name: "OpenAI Codex", state: "error", source: "Codex CLI", host: "someones-mac", account: "Work",
    windows: [], updatedAt: "2030-01-01T00:00:00.000Z",
    message: "spawn /Users/someone/codex ENOENT",
    readings: [{ source: "Local file /Users/someone/quota.json", message: null, usedPercent: 12.5 }],
  };
  const sent = outboundSnapshot({
    generatedAt: "2030-01-01T00:00:00.000Z",
    collector: { host: "someones-mac", version: "1", state: "online", startedAt: "2030-01-01T00:00:00.000Z" },
    providers: [card],
  });
  assert.doesNotMatch(JSON.stringify(sent), /someone/);
  assert.equal(sent.providers[0].updatedAt, card.updatedAt);
  assert.equal(sent.providers[0].readings[0].usedPercent, 12.5);
});

test("redacts extended credentials, URL secrets, Windows/UNC paths, mDNS hosts, and local hostname", () => {
  const cases = {
    "https://alice:s3cr3t@proxy.corp.local:8080/v1": "https://[credential]@[host]:8080/v1",
    "GET https://api.example.com/v1?api_key=abc123456&ok=1": "GET https://api.example.com/v1?api_key=[credential]&ok=1",
    "Authorization: Basic dXNlcjpwYXNzMTIzNA==": "Authorization: [credential]",
    "Authorization: bearer AbCdEf0123456789": "Authorization: [credential]",
    "keys xai-FAKE0123456789 and ghu_FAKE0123456789 and ghs_FAKE0123456789": "keys [credential] and [credential] and [credential]",
    "google AIzaSyD_FAKE012345678901234 and ya29.a0AfH6SMB_FAKE_TOKEN_123456": "google [credential] and [credential]",
    "google token=1//0gFAKE_REFRESH_TOKEN_123456": "google token=[credential]",
    "C:/Users/alice/app/bin and file:///C:/Users/alice/index.js": "[path] and [path]",
    "\\\\CORP-FS01\\home\\alice\\file.json and /etc/hosts": "[path] and [path]",
    "error [alice@corp.example], failed on My-Studio-Mac and laptop.local": "error [[account]], failed on [host] and [host]",
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(withoutLocalDetails(input, "/Users/alice/", "My-Studio-Mac"), expected);
  }
  assert.equal(
    withoutLocalDetails("spawn C:\\Users\\Some One\\bin\\claude.exe ENOENT", "C:\\Users\\Some One\\"),
    "spawn [path] ENOENT",
  );
  assert.equal(withoutLocalDetails(null), "");

  const sent = outboundSnapshot({
    generatedAt: "2030-01-01T00:00:00.000Z",
    collector: { host: "studio-box.local", version: "1", state: "online", startedAt: "2030-01-01T00:00:00.000Z" },
    providers: [{
      id: "codex",
      name: "OpenAI Codex",
      state: "error",
      updatedAt: "2030-01-01T00:00:00.000Z",
      windows: [],
      message: "socket reset on studio-box and studio-box.local",
    }],
  });
  assert.equal(sent.providers[0].id, "codex");
  assert.equal(sent.providers[0].message, "socket reset on [host] and [host]");
});
