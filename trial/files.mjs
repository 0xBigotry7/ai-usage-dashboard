// files.mjs watch <file> <seconds>: one line for each change of the files that matter, with the time. It asks nobody.
// files.mjs change <settings before, or none> <settings now>: what else than statusLine differs.
// files.mjs times <words file> <files file> <start, in seconds>: the times of the rings and of the line in Claude Code's settings.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") { console.log("only for a hosted runner"); process.exit(64); }
const [what, ...rest] = process.argv.slice(2), home = homedir();
const attempt = f => { try { return f(); } catch { return null; } };
const clock = ms => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(11, 23);
if (what === "watch") {
  const [file, seconds] = rest, end = Date.now() + seconds * 1000, last = {};
  const say = (key, value) => { value = JSON.stringify(value); if (last[key] === value) return; last[key] = value; const t = Date.now(); appendFileSync(file, `${(t / 1000).toFixed(3)}\t${clock(t)}\t${key}\t${value}\n`); };
  const mode = path => attempt(() => (lstatSync(path).mode & 0o7777).toString(8)) ?? "none";
  while (Date.now() < end && !existsSync(`${file}.stop`)) {
    const hub = join(home, ".usage-hub"), settings = join(home, ".claude/settings.json"), text = attempt(() => readFileSync(settings, "utf8"));
    say("files in .usage-hub", attempt(() => readdirSync(hub).filter(n => !/-(wal|shm)$/.test(n)).sort()));
    say("mode of .usage-hub", mode(hub));
    say("mode of local-key", mode(join(hub, "local-key")));
    say("own node", existsSync(join(hub, "node/bin/node")));
    say("claude settings", text === null ? "none" : { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex").slice(0, 12), line: text.includes('"statusLine"') });
    say("files in .claude", attempt(() => readdirSync(join(home, ".claude")).sort()));
    await new Promise(done => setTimeout(done, 40));
  }
} else if (what === "change") {
  const load = path => path === "none" ? {} : JSON.parse(readFileSync(path, "utf8")), { statusLine, ...others } = load(rest[1]);
  console.log(JSON.stringify({ onlyStatusLine: Boolean(statusLine) && JSON.stringify(others) === JSON.stringify(load(rest[0])), statusLine }));
} else if (what === "times") {
  const [words, files, start] = rest, from = Number(start);
  const rows = readFileSync(words, "utf8").trim().split("\n").map(l => l.split("\t")).filter(r => Number(r[0]) >= from);
  const first = test => { const r = rows.find(test); return r ? Number(r[0]) - from : null; }, show = s => s === null ? "never" : `${s.toFixed(1)} s`;
  // The update job gives one of them another name, and the first of two accounts has a number.
  const names = { "OpenAI Codex": "OpenAI Codex( #1)?", "Claude Code": "Claude Code", "Kimi Code": "Kimi (Code|at home)" };
  const ring = name => first(r => r[2] === "+" && new RegExp(`^${names[name]}, \\d+ ?%`).test(r[3]));
  const app = first(r => r[2] === "#" && r[3].startsWith("running")), rings = Object.fromEntries(["OpenAI Codex", "Claude Code", "Kimi Code"].map(n => [n, ring(n)]));
  const got = Object.values(rings).filter(v => v !== null), line = existsSync(files) ? readFileSync(files, "utf8").trim().split("\n").map(l => l.split("\t")).find(r => Number(r[0]) >= from && r[2] === "claude settings" && r[3].includes('"line":true')) : null;
  const note = first(r => r[2] === "+" && r[3].startsWith("BurnRings is adding one line"));
  console.log(JSON.stringify({ app: show(app), window: show(first(r => r[2] === "#" && r[3].startsWith("front window: BurnRings"))), ...Object.fromEntries(Object.entries(rings).map(([k, v]) => [k, show(v)])),
    first: show(got.length ? Math.min(...got) : null), last: show(got.length === 3 ? Math.max(...got) : null), firstFromApp: show(got.length && app !== null ? Math.min(...got) - app : null), lastFromApp: show(got.length === 3 && app !== null ? Math.max(...got) - app : null),
    note: show(note), line: show(line ? Number(line[0]) - from : null), ringsShown: got.length }));
}
