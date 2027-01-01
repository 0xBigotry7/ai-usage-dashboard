// Loaded into a program of ours ahead of its own code, next to mock-vendors.mjs:
// writes down every process it starts and every address it opens a connection to
// without fetch.
import { appendFileSync } from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const note = line => appendFileSync(process.env.TEST_STARTED, `${line}\n`);
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const real = childProcess[name];
  childProcess[name] = (...args) => {
    note(`start ${args[0]} ${Array.isArray(args[1]) ? args[1].join(" ") : ""}`);
    return real(...args);
  };
}
syncBuiltinESMExports();

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  note(`connect ${options?.host ?? options?.path ?? options}`);
  return connect.apply(this, args);
};
