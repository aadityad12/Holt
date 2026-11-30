// Run as a child process by sockets.test.ts. Takes the start-up lock for a
// socket path, reports it, and holds it until it is told to release it.
import { createInterface } from "node:readline";
import { acquireSocketLock } from "../../src/sockets.js";

const [socketPath, maxHoldMs] = process.argv.slice(2);
if (socketPath === undefined || maxHoldMs === undefined) {
  throw new Error("usage: socket-lock-child <socketPath> <maxHoldMs>");
}
const lock = acquireSocketLock(socketPath);
const finish = (): void => {
  lock.release();
  process.exit(0);
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "release") {
    finish();
  }
});
// Safety net so a test that died does not leave this process behind.
setTimeout(finish, Number(maxHoldMs));
process.stdout.write("locked\n");
