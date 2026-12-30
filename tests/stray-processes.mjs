// Finds and stops the processes a test left behind. A test that starts
// `burnrings` starts a collector at one remove, and that collector has no
// handle here: it is found by the scratch folder its command line names.
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

// Every running process whose command line contains `marker`.
export async function processesNaming(marker) {
  const { stdout } = await run("ps", ["-A", "-ww", "-o", "pid=,args="], { maxBuffer: 64 * 1024 * 1024 });
  const found = [];
  for (const line of stdout.split("\n")) {
    const [, pid, command] = line.match(/^\s*(\d+)\s+(.*)$/) || [];
    if (command?.includes(marker) && Number(pid) !== process.pid) found.push({ pid: Number(pid), command });
  }
  return found;
}

// Gives them `graceMs` to go by themselves, kills the ones that stay, and
// returns those: an empty list means nothing was left running.
export async function stopProcessesNaming(marker, { graceMs = 0 } = {}) {
  const deadline = Date.now() + graceMs;
  let left = await processesNaming(marker);
  while (left.length && Date.now() < deadline) {
    await delay(100);
    left = await processesNaming(marker);
  }
  for (const { pid } of left) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone since it was listed.
    }
  }
  for (let attempt = 0; attempt < 50 && left.length && (await processesNaming(marker)).length; attempt++) {
    await delay(100);
  }
  return left;
}

// Run as a program, this waits for the test that started it to go, however it
// goes: its input closes when that process ends, killed outright included,
// where none of the test's own clean-up runs. The folder is given in the
// environment so that this process does not name it.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const marker = process.env.STRAY_PROCESS_MARKER;
  if (!marker) throw new Error("STRAY_PROCESS_MARKER is not set");
  process.stdin.resume().on("close", async () => {
    await stopProcessesNaming(marker);
    await rm(marker, { recursive: true, force: true });
    process.exit(0);
  });
}
