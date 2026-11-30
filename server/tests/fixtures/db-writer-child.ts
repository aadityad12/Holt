// Tries a write without waiting for another connection to release its lock.
import Database from "better-sqlite3";

const [path] = process.argv.slice(2);
if (path === undefined) {
  throw new Error("usage: db-writer-child <path>");
}
const db = new Database(path, { fileMustExist: true });
db.pragma("busy_timeout = 0");
process.stdout.write("ready\n");
try {
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT INTO writes VALUES (3); COMMIT");
  process.stdout.write("committed\n");
} catch (error) {
  if (
    db.inTransaction ||
    !(error instanceof Database.SqliteError) ||
    error.code !== "SQLITE_BUSY"
  ) {
    throw error;
  }
  process.stdout.write(`${error.code}\n`);
} finally {
  db.close();
}
