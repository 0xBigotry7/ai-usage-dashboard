// furnish.mjs <folder> <none|other> [two]: what three tools that were used before leave in a home. All of it is made up.
// With "two" there is a second Codex account in a home of its own.
// It adds files to a throw-away home and never overwrites one that is there.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") { console.log("only for a hosted runner"); process.exit(64); }
const [HOME, settings = "none", two] = process.argv.slice(2), now = Date.now(), H = 3600_000, top = Math.floor(now / H) * H;
const iso = ms => new Date(ms).toISOString();
const put = (path, content, mode = 0o600) => {
  path = join(HOME, path);
  if (existsSync(path)) { console.log("already there, left alone:", path); return; }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2), { mode });
};
// Claude Code, last asked about its limits three hours ago.
put(".claude.json", { numStartups: 41, installMethod: "native", autoUpdates: true, hasCompletedOnboarding: true, lastOnboardingVersion: "2.1.300",
  oauthAccount: { accountUuid: "00000000-0000-4000-8000-00000000c1a0", emailAddress: "alex@example.com", organizationUuid: "00000000-0000-4000-8000-00000000c1a1", organizationName: "Alex" },
  projects: { "/Users/alex/app": { allowedTools: [], history: [] } },
  cachedUsageUtilization: { fetchedAtMs: now - 3 * H, accountUuid: "00000000-0000-4000-8000-00000000c1a0", utilization: {
    five_hour: { utilization: 22, resets_at: iso(top + 2.5 * H) }, seven_day: { utilization: 41, resets_at: iso(top + 78 * H) },
    limits: [{ kind: "weekly_scoped", percent: 63, resets_at: iso(top + 78 * H), scope: { model: { display_name: "Fable" } } }] } } });
for (let f = 0; f < 4; f++) put(`.claude/projects/-Users-alex-app/00000000-0000-4000-8000-0000000000a${f}.jsonl`, Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: "assistant", uuid: `u${f}-${i}`, requestId: `r${f}-${i}`, sessionId: `s${f}`, cwd: "/Users/alex/app",
  timestamp: iso(now - f * 2 * H - i * 60_000), message: { id: `m${f}-${i}`, role: "assistant", model: "claude-opus-5-6", usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 40000, cache_creation_input_tokens: 2000 } } }) + "\n").join(""));
if (settings === "other") put(".claude/settings.json", `{
    "model": "opus",
    "permissions": {
        "allow": ["Bash(npm run test:*)", "Read(~/notes/**)"],
        "deny": []
    },
    "env": { "EDITOR": "vim" },
    "alwaysThinkingEnabled": true
}
`, 0o644);
// Codex
put(".codex/auth.json", { OPENAI_API_KEY: null, tokens: { id_token: "made-up", access_token: "made-up-codex-access", refresh_token: "made-up-codex-refresh", account_id: "made-up-account" }, last_refresh: iso(now - 20 * H) });
put(".codex/config.toml", 'model = "gpt-6.2-codex"\n');
for (let f = 0; f < 3; f++) { const at = now - f * 5 * H, day = iso(at).slice(0, 10).replaceAll("-", "/"); let total = 0;
  const lines = [{ timestamp: iso(at), type: "session_meta", payload: { id: "c" + f, cwd: "/Users/alex/app" } }, { timestamp: iso(at), type: "turn_context", payload: { model: "gpt-6.2-codex" } }];
  for (let i = 0; i < 20; i++) { total += 5000; lines.push({ timestamp: iso(at + i * 1000), type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: total / 10, reasoning_output_tokens: 0, total_tokens: total * 1.1 }, last_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 5500 } } } }); }
  put(`.codex/sessions/${day}/rollout-${iso(at).replaceAll(":", "-").slice(0, 19)}-c${f}.jsonl`, lines.map(l => JSON.stringify(l)).join("\n") + "\n"); }
if (two === "two") { const at = now - 600_000, seconds = ms => Math.floor(ms / 1000), id = "00000000-0000-4000-8000-0000000000c9";
  put(".codex-work/auth.json", { OPENAI_API_KEY: null, tokens: { id_token: "made-up", access_token: "made-up-codex-two", refresh_token: "made-up-codex-two", account_id: "made-up-account-two" }, last_refresh: iso(now - 20 * H) });
  put(`.codex-work/sessions/${iso(at).slice(0, 10).replaceAll("-", "/")}/rollout-${iso(at).replaceAll(":", "-").slice(0, 19)}-${id}.jsonl`, [
    { timestamp: iso(at), type: "session_meta", payload: { id, cwd: "/Users/alex/work" } }, { timestamp: iso(at), type: "turn_context", payload: { model: "gpt-6.2-codex" } },
    { timestamp: iso(at + 1000), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 900, reasoning_output_tokens: 0, total_tokens: 9900 },
      last_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 900, reasoning_output_tokens: 0, total_tokens: 9900 } },
      rate_limits: { plan_type: "plus", primary: { used_percent: 21, window_minutes: 300, resets_at: seconds(top + 3 * H) }, secondary: { used_percent: 57, window_minutes: 10080, resets_at: seconds(top + 60 * H) } } } },
  ].map(l => JSON.stringify(l)).join("\n") + "\n"); }
// Kimi Code, whose sign-in is good for the length of this trial.
put(".kimi-code/credentials/kimi-code.json", { access_token: "made-up-kimi-access", refresh_token: "made-up-kimi-refresh", token_type: "Bearer", expires_at: Math.round(now / 1000) + 86400 });
put(".kimi-code/config.toml", 'default_model = "k3.2-flash"\n');
console.log("furnished with made-up sign-ins; settings of Claude Code:", settings);
