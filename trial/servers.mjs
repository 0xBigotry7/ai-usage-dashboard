// The made-up servers of the trial, all on this throw-away Mac: servers.mjs <folder>
//   127.0.0.1   the vendors that are asked for quotas (chatgpt.com, api.kimi.com); answers stand in answers.json
//   127.0.0.67  a GitHub with one release of BurnRings; offer.json names it and can be changed meanwhile
//   127.0.0.68  the service for the sign-in to sync and the page it leads to, both under names that exist nowhere (lib.sh says why)
//   127.0.0.69  the name server for first-start.test. It has an address of its own: on 127.0.0.66 every packet is counted
//               as one for Anthropic, and a browser's question for the service's name was
//   127.0.0.66  a dead end for Anthropic's names: says "no such name", and writes down in names.log which one was asked for
// Every request is written down in requests.log, without the values of its query.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { createServer } from "node:https";
import { basename, join } from "node:path";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") { console.log("only for a hosted runner"); process.exit(64); }
const DIR = process.argv[2], read = name => readFileSync(join(DIR, name));
const tls = { cert: read("server.crt"), key: read("server.key") };
const clock = ms => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(11, 23);
function note(server, request, status, bytes) {
  const at = Date.now(), url = new URL(request.url, "https://x");
  appendFileSync(join(DIR, "requests.log"), JSON.stringify({ t: at / 1000, at: clock(at), server, to: request.headers.host + url.pathname,
    query: [...url.searchParams.keys()].join(",") || undefined, method: request.method, agent: request.headers["user-agent"],
    signed: request.headers.authorization?.replace(/^Bearer /, "").slice(0, 24), status, bytes }) + "\n");
}
const serve = (name, address, answer) => createServer(tls, (request, response) => {
  request.resume();
  request.on("end", async () => {
    let out;
    try { out = await answer(request); } catch (error) { out = { status: 500, body: String(error) }; }
    const body = Buffer.from(out.body ?? "");
    note(name, request, out.status, body.length);
    response.writeHead(out.status, { "content-type": out.type ?? "text/plain", "content-length": body.length, ...out.headers });
    response.end(request.method === "HEAD" ? undefined : body);
  });
}).on("error", error => { console.error(name, error.message); process.exit(1); }).listen(443, address, () => console.log(name, "on", address));

// "+3h" stands for a moment from now: in seconds for "reset_at", as text elsewhere.
const fill = (v, k) => Array.isArray(v) ? v.map(x => fill(x)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, fill(b, a)]))
  : typeof v === "string" && /^\+[\d.]+h$/.test(v) ? (t => k === "reset_at" ? t : new Date(t * 1000).toISOString())(Math.floor(Date.now() / 3600_000) * 3600 + parseFloat(v.slice(1)) * 3600) : v;
serve("vendor", "127.0.0.1", async request => {
  const answers = JSON.parse(read("answers.json")), found = answers[request.headers.host + new URL(request.url, "https://x").pathname];
  await new Promise(done => setTimeout(done, (answers.delay ?? 0.3) * 1000));
  return { status: found ? 200 : 404, type: "application/json", body: JSON.stringify(found ? fill(found) : {}) };
});

serve("github", "127.0.0.67", request => {
  const { version, zip } = JSON.parse(read("offer.json")), path = new URL(request.url, "https://x").pathname, host = request.headers.host;
  const name = `AI-Usage-Dashboard-Menu-Bar-${version}-adhoc.zip`, base = "https://github.com/0xBigotry7/burnrings/releases";
  const at = host + path, file = [name, `${name}.sha256`].find(n => path.endsWith(`/${n}`));
  if (at === "api.github.com/repos/0xBigotry7/burnrings/releases/latest") return { status: 200, type: "application/json", body: JSON.stringify({ tag_name: `v${version}`, html_url: `${base}/tag/v${version}`,
    draft: false, prerelease: false, published_at: "2027-01-01T13:00:00Z", body: "## What's Changed\n* A made-up release for a trial\n", assets: [name, `${name}.sha256`].map(n => ({ name: n, browser_download_url: `${base}/download/v${version}/${n}` })) }) };
  if (at === "github.com/0xBigotry7/burnrings/releases/latest") return { status: 302, headers: { location: `${base}/tag/v${version}` } };
  if (at === `github.com/0xBigotry7/burnrings/releases/tag/v${version}`) return { status: 200, type: "text/html", body: `<!doctype html><title>v${version}</title>A made-up release page\n` };
  if (at.startsWith(`github.com/0xBigotry7/burnrings/releases/download/v${version}/`) && file) return { status: 302, headers: { location: `https://release-assets.githubusercontent.com/made-up/${file}` } };
  if (host === "release-assets.githubusercontent.com" && file) return { status: 200, type: "application/octet-stream",
    body: file === name ? readFileSync(zip) : `${createHash("sha256").update(readFileSync(zip)).digest("hex")}  ${basename(name)}\n` };
  return { status: 404, body: "Not Found" };
});

serve("service", "127.0.0.68", request => {
  const at = request.headers.host + new URL(request.url, "https://x").pathname;
  if (at === "sync.first-start.test/v1/auth/providers") return { status: 200, type: "application/json", body: JSON.stringify({ recoveryCode: true, github: true, google: true, emailOtp: true }) };
  if (at === "sync.first-start.test/v1/auth/github/start") return { status: 302, headers: { location: "https://github.first-start.test/login/oauth/authorize?client_id=made-up&state=made-up" } };
  if (at === "github.first-start.test/login/oauth/authorize") return { status: 200, type: "text/html", body: "<!doctype html><title>A made-up GitHub sign-in page</title><h1>A made-up GitHub sign-in page</h1>\n" };
  return { status: 404, type: "application/json", body: "{}" };
});
for (const address of ["127.0.0.66", "127.0.0.69"]) {
const names = createSocket("udp4");
names.on("message", (question, from) => {
  const parts = []; let at = 12;
  while (question[at]) { parts.push(question.subarray(at + 1, at + 1 + question[at]).toString("latin1")); at += question[at] + 1; }
  const name = parts.join("."), type = question.readUInt16BE(at + 1), ours = /(^|\.)first-start\.test$/i.test(name), known = ours && type === 1;
  // macOS also asks a name server about itself (_dns.resolver.arpa), and at 127.0.0.69 that is nobody's question for Anthropic.
  appendFileSync(join(DIR, address === "127.0.0.69" && !/anthropic|claude/i.test(name) ? "names-service.log" : "names.log"), `${clock(Date.now())} ${name} type ${type}\n`);
  const answer = Buffer.concat([question.subarray(0, at + 5), known ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 127, 0, 0, 68]) : Buffer.alloc(0)]);
  [ours ? 0x8580 : 0x8183, 1, known ? 1 : 0, 0, 0].forEach((value, i) => answer.writeUInt16BE(value, 2 + i * 2));
  names.send(answer, from.port, from.address);
}).on("error", error => console.error("names", error.message)).bind(53, address, () => console.log("names on", address));
}
writeFileSync(join(DIR, "servers.pid"), String(process.pid));
