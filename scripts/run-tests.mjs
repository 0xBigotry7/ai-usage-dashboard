import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const builtTests = [
  "tests/cli-start.test.mjs",
  "tests/rendered-html.test.mjs",
  "tests/web-runtime.test.mjs",
];

// Keep the checkout and the generated copies of its code separate. New tests
// run before the build unless they use the .built.test.mjs suffix.
export function discoverTests(directory = root) {
  const groups = { unit: [], built: [] };
  const ignored = new Set(["node_modules", "dist", "out", "prebuilt", "coverage", "outputs", "work"]);
  function visit(prefix) {
    for (const entry of readdirSync(resolve(directory, prefix), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
      const name = prefix + entry.name;
      if (entry.isDirectory()) visit(name + "/");
      if (!entry.isFile() || !/\.test\.[cm]?[jt]s$/.test(name)) continue;
      const built = builtTests.includes(name) || /\.built\.test\./.test(name);
      groups[built ? "built" : "unit"].push(name);
    }
  }
  visit("");
  groups.unit.sort();
  groups.built.sort();
  return groups;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stage = process.argv[2];
  if (!["unit", "built"].includes(stage)) throw new Error("Choose the unit or built test suite");
  const files = discoverTests()[stage];
  if (!files.length) throw new Error(`No ${stage} tests found`);
  console.log(`Running ${files.length} ${stage} test files`);
  const result = spawnSync(process.execPath, [
    "--experimental-strip-types", "--test", ...files.map(file => resolve(root, file)),
  ], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
