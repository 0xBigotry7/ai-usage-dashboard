// Which collector the black-box tests start. By default the one in this
// repository, with Node. BURNRINGS_COLLECTOR_BIN names another program that
// keeps the same contract (environment in, HTTP out, "listening" on Node's
// IPC channel), and BURNRINGS_COLLECTOR_SOURCES the sources it can read, so
// that the tests of the others are skipped and not failed.
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));
const bin = process.env.BURNRINGS_COLLECTOR_BIN?.trim();
const has = new Set((process.env.BURNRINGS_COLLECTOR_SOURCES ?? "").split(/[,\s]+/).filter(Boolean));

export const external = Boolean(bin);

// For spawn(...collectorCommand(flags), options). Node's flags are for Node.
export function collectorCommand(nodeFlags = []) {
  return bin ? [bin, []] : [process.execPath, [...nodeFlags, serverPath]];
}

// For a test's { skip }: false for the repository's own collector, else the
// reason when the program under test lacks something the test needs. A need
// is a source id or a part of the collector, such as "node-hooks" for tests
// that inject a clock or a fetch into Node.
export function unlessCollectorHas(...needs) {
  if (!bin) return false;
  const missing = needs.filter((need) => !has.has(need));
  return missing.length ? `the collector under test lacks ${missing.join(", ")}` : false;
}
