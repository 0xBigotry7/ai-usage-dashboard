// Loaded into the collector that server.test.mjs starts, ahead of its own code.
// A number sent to the process closes the lid for that many milliseconds: the
// clock jumps and, as in a real sleep, nothing runs in between.
const clock = Date.now;
let slept = 0;
Date.now = () => clock() + slept;
process.on("message", (milliseconds) => {
  slept += milliseconds;
  process.send("awake");
});
