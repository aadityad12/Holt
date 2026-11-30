// Run as a child process by migrate.test.ts. Waits for the "go" file, then
// opens the database, so several children start at the same moment.
import { existsSync } from "node:fs";
import { openDatabase } from "../../src/db.js";

const [dataDir, goFile] = process.argv.slice(2);
if (dataDir === undefined || goFile === undefined) {
  throw new Error("usage: db-child <dataDir> <goFile>");
}
process.stdout.write("ready\n");
while (!existsSync(goFile)) {
  // Spin: the window to hit is the gap between lstat and open in prepareDatabaseFile.
}
const db = openDatabase(dataDir);
const mode = db.pragma("journal_mode", { simple: true });
db.close();
process.stdout.write(`opened ${String(mode)}\n`);
