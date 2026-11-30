// Run as a child process by migrate.test.ts. Holds an exclusive lock on a
// database file for a while, then releases it.
import Database from "better-sqlite3";

const [path, holdMs] = process.argv.slice(2);
if (path === undefined || holdMs === undefined) {
  throw new Error("usage: lock-child <path> <holdMs>");
}
const db = new Database(path);
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("locked\n");
setTimeout(() => {
  db.exec("COMMIT");
  db.close();
}, Number(holdMs));
