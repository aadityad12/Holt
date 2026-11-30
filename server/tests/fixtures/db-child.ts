// Run as a child process by migrate.test.ts. Waits for the "go" file, then
// opens the database, so several children start at the same moment.
import { existsSync } from "node:fs";
import { openDatabase } from "../../src/db.js";

/** How long to wait for the go file before giving up, in wall-clock time. */
const GO_DEADLINE_MS = 10_000;

const [dataDir, goFile] = process.argv.slice(2);
if (dataDir === undefined || goFile === undefined) {
  throw new Error("usage: db-child <dataDir> <goFile>");
}
process.stdout.write("ready\n");
const deadline = Date.now() + GO_DEADLINE_MS;
while (!existsSync(goFile)) {
  // Spin: the window to hit is the gap between lstat and open in prepareDatabaseFile.
  if (Date.now() > deadline) {
    process.stderr.write(`db-child: no go file after ${GO_DEADLINE_MS} ms\n`);
    process.exit(3);
  }
}
const db = openDatabase(dataDir);
const mode = db.pragma("journal_mode", { simple: true });
db.close();
process.stdout.write(`opened ${String(mode)}\n`);
