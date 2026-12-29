// Loaded into the collector that server.test.mjs starts, ahead of its own code.
// A number sent to the process closes the lid for that many milliseconds: the
// clock jumps and, as in a real sleep, nothing runs in between.
import { appendFileSync } from "node:fs";

// Record attempts without dispatching a single external request.
if (process.env.TEST_FETCH_LOG) {
  globalThis.fetch = async url => {
    appendFileSync(process.env.TEST_FETCH_LOG, new URL(url).pathname + "\n");
    return Response.json({ github: true, google: true });
  };
}

const clock = Date.now;
let slept = 0;
Date.now = () => clock() + slept;
process.on("message", (milliseconds) => {
  slept += milliseconds;
  process.send("awake");
});

// Hold one synthetic rollout open until the test releases it. The HTTP
// listener and the rest of the collector keep working during this read.
if (process.env.TEST_PAUSED_ROLLOUT) {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { PassThrough } = await import("node:stream");
  const original = fs.createReadStream;
  fs.createReadStream = (path, ...args) => {
    if (path !== process.env.TEST_PAUSED_ROLLOUT) return original(path, ...args);
    const stream = new PassThrough();
    const timer = setInterval(() => {
      if (!fs.existsSync(path + ".continue")) return;
      clearInterval(timer);
      original(path, ...args).pipe(stream);
    }, 40);
    return stream;
  };
  syncBuiltinESMExports();
}
