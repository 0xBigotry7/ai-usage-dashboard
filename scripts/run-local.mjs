// `npm run local`: the collector and the web dashboard in one terminal. If either
// dies, both stop, so a half-running setup never looks fine.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const commands = [
  {
    name: "collector",
    command: process.execPath,
    args: ["--enable-source-maps", "collector/server.mjs"],
  },
  {
    name: "dashboard",
    command: "npm",
    args: ["run", "dev"],
  },
];

const children = commands.map(({ name, command, args }) => {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["inherit", "pipe", "pipe"],
  });
  // A burst of output holds several lines, and each one gets its name.
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    createInterface({ input: from }).on("line", (line) => to.write(`[${name}] ${line}\n`));
  }
  return child;
});

let stopping = false;
function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  // Usually both are gone sooner, and Node then leaves by itself, with this.
  process.exitCode = exitCode;
  // Half a second for the collector to close its database.
  setTimeout(() => process.exit(exitCode), 500).unref();
}

for (const child of children) {
  child.on("error", (error) => {
    if (stopping) return;
    console.error(`Could not start local service: ${error.message}`);
    stop(1);
  });
  // Neither service ends by itself, so one that does has failed, whatever
  // status it leaves with.
  child.on("exit", (code, signal) => {
    if (stopping) return;
    console.error(`Local service exited unexpectedly: ${signal || code}`);
    stop(code || 1);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => stop(0));
}
