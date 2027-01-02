// One limit of an older reading among current ones, on the card of Claude Code. The line gives the 5-hour and the weekly
// limit and knows nothing of Fable's, which comes from the last /usage that Claude Code saved. 1.6.0 first drew both alike.
//   fable.mjs set <home> <old|fresh|low>          makes Fable's reading that old and that low in the made-up ~/.claude.json
//   fable.mjs judge <old|fresh|low> <tree> <bmp>  what the card says (to VoiceOver) and shows: ends with 1 if something is not right
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") { console.log("only for a hosted runner"); process.exit(64); }
const [what, ...rest] = process.argv.slice(2);
// Each case has a number of its own, so that the card of one is never taken for the card of another.
const CASES = { old: { left: 37, minutes: 180 }, fresh: { left: 36, minutes: 1 }, low: { left: 7, minutes: 180 } };

if (what === "set") {
  const path = join(rest[0], ".claude.json"), file = JSON.parse(readFileSync(path, "utf8")), { left, minutes } = CASES[rest[1]];
  file.cachedUsageUtilization.fetchedAtMs = Date.now() - minutes * 60_000;
  file.cachedUsageUtilization.utilization.limits[0].percent = 100 - left;
  writeFileSync(`${path}.new`, JSON.stringify(file, null, 2)); chmodSync(`${path}.new`, 0o600); renameSync(`${path}.new`, path);
  console.log(left);
  process.exit(0);
}

const [name, treeFile, pictureFile] = rest, { left } = CASES[name], old = name !== "fresh", wrong = [];
const tree = readFileSync(treeFile, "utf8"), card = tree.match(/Button \[(\d+),(\d+) (\d+)x(\d+)\] "(Claude Code, [^"]*Weekly [^"]*)"/);
if (!card) { console.log("the card of Claude Code is not there"); process.exit(1); }
const [x, y, width] = card.slice(1).map(Number), words = card[5];

// What VoiceOver reads: every limit with what belongs to it, and at the end what is true of the whole card.
const ages = { weekly: [], fable: [], fiveHour: [] }, phrases = words.split(", "), freshness = phrases.pop(); let limit;
for (const phrase of phrases) {
  if (/^Weekly \d/.test(phrase)) limit = "weekly"; else if (/^Fable\b.* \d+ ?% remaining/.test(phrase)) limit = "fable"; else if (/^5-hour \d/.test(phrase)) limit = "fiveHour";
  if (/\bago\b|last read/i.test(phrase)) ages[/Fable/.test(phrase) ? "fable" : limit ?? "weekly"].push(phrase);
}
if (!words.includes("Weekly 52% remaining") || !words.includes("5-hour 67% remaining")) wrong.push("not the figures of the line");
if (!new RegExp(`Fable[^,]* ${left}% remaining`).test(words)) wrong.push(`Fable is not at ${left} %`);
if (ages.weekly.length || ages.fiveHour.length) wrong.push("an age with a current limit");
if (!/^updated (just now|[1-4]m ago)$/i.test(freshness)) wrong.push(`the card does not count as current: "${freshness}"`);
if (old && !ages.fable.some(age => /\b3 ?(h|hr|hours)\b/.test(age))) wrong.push("no age of 3 hours with Fable");
if (!old && ages.fable.length) wrong.push("an age with the fresh Fable");
const line = tree.match(/Button\*? \[\d+,\d+ \d+x30\] "(Claude Code, [^"]*)"/)?.[1];
// A card with a limit at the alert line says so in the sidebar too, whichever limit it is.
const wantedLine = name === "low" ? "Claude Code, 52%, At the alert line" : "Claude Code, 52%";
if (line !== wantedLine) wrong.push(`the sidebar does not say "${wantedLine}"`);

// What the eye sees. The places are measured from the corner of the card on a screen of scale 1: the rings have their
// middle at 112, 102.5; outside is the weekly limit, then Fable's, inside the 5-hour one. Below are the numbers, on the right.
const bmp = readFileSync(pictureFile), start = bmp.readUInt32LE(10), columns = bmp.readInt32LE(18), rows = bmp.readInt32LE(22), bytes = bmp.readUInt16LE(28) / 8;
const pixel = (px, py) => { const at = start + (rows > 0 ? rows - 1 - py : py) * Math.ceil(columns * bytes / 4) * 4 + px * bytes, [b, g, r] = bmp.subarray(at, at + 3);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const hue = !d ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { hue: Math.round(hue * 60), strength: max ? Math.round(d / max * 100) : 0, light: Math.round(max / 2.55), sum: r + g + b }; };
const middle = list => list[Math.floor(list.length / 2)];
const ring = radius => { const seen = [];
  for (const degrees of [10, 12, 14, 16]) for (const r of [radius - 1, radius, radius + 1]) { const a = degrees * Math.PI / 180; seen.push(pixel(Math.round(x + 112 + r * Math.sin(a)), Math.round(y + 102.5 - r * Math.cos(a)))); }
  return middle(seen.sort((a, b) => a.strength - b.strength)); };
// The ink of a number: its darkest dots.
const number = (top, bottom) => { const seen = [];
  for (let py = y + top; py <= y + bottom; py++) for (let px = x + 150; px < x + width - 10; px++) seen.push(pixel(px, py));
  return middle(seen.sort((a, b) => a.sum - b.sum).slice(0, 9)); };
const ringIs = ({ strength }) => strength >= 50 ? "full" : strength >= 15 ? "faded" : "grey";
const numberIs = ({ hue, strength }) => strength < 15 ? "grey" : hue <= 8 || hue >= 350 ? "red" : hue >= 11 && hue <= 24 ? "orange" : "of another colour";
const told = [];
for (const [what, radius, top, bottom, wantedRing, wantedNumber] of [
  ["weekly", 44, 163, 180, ["full"], "orange"],
  ["Fable", 34, 192, 199, name === "fresh" ? ["full"] : ["faded", "grey"], { old: "grey", fresh: "orange", low: "red" }[name]],
  ["5-hour", 23, 210, 217, ["full"], "orange"],
]) {
  const r = ring(radius), n = number(top, bottom);
  told.push(`${what} ring ${ringIs(r)} (${r.strength}), number ${numberIs(n)} (${n.hue}/${n.strength}/${n.light})`);
  if (!wantedRing.includes(ringIs(r))) wrong.push(`the ring of ${what} is ${ringIs(r)}`);
  if (numberIs(n) !== wantedNumber) wrong.push(`the number of ${what} is ${numberIs(n)}`);
}
console.log(`${wrong.length ? `${wrong.join("; ")} | ` : ""}${told.join("; ")} | sidebar: ${line ?? "no line"} | said of Fable's age: ${ages.fable.join(", ") || "nothing"} | the card: ${freshness}`);
process.exit(wrong.length ? 1 : 0);
