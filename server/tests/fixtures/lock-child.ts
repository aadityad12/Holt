// Run as a child process by tests. Holds a lock on a database file
// until it is told to let go: a "release" line on stdin, or the safety timeout,
// whichever comes first. The timeout only stops a test that died from leaving
// this process behind.
import { createInterface } from "node:readline";
import Database from "better-sqlite3";

const [path, maxHoldMs, mode] = process.argv.slice(2);
if (path === undefined || maxHoldMs === undefined) {
  throw new Error("usage: lock-child <path> <maxHoldMs> [read]");
}
const db = new Database(path);
db.exec(mode === "read" ? "BEGIN; SELECT * FROM sqlite_schema" : "BEGIN EXCLUSIVE");

let released = false;
const release = (): void => {
  if (released) {
    return;
  }
  released = true;
  db.exec("COMMIT");
  db.close();
  process.stdout.write("released\n");
  process.exit(0);
};

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "release") {
    release();
  }
});
setTimeout(release, Number(maxHoldMs));
process.stdout.write("locked\n");
