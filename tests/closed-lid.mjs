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
