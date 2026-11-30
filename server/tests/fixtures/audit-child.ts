// Run as a child process by audit.test.ts. Waits for the "go" file, then
// appends <count> audit rows, so several processes write at the same moment.
import { existsSync } from "node:fs";
import { createAudit } from "../../src/audit.js";
import { openDatabase } from "../../src/db.js";

/** How long to wait for the go file before giving up, in wall-clock time. */
const GO_DEADLINE_MS = 10_000;

const [dataDir, goFile, countText, label] = process.argv.slice(2);
if (
  dataDir === undefined ||
  goFile === undefined ||
  countText === undefined ||
  label === undefined
) {
  throw new Error("usage: audit-child <dataDir> <goFile> <count> <label>");
}
const db = openDatabase(dataDir);
const audit = createAudit({
  db,
  logger: {
    error: (fields) => {
      process.stderr.write(`audit-child: ${String((fields as { err?: unknown }).err)}\n`);
    },
  },
});
process.stdout.write("ready\n");
const deadline = Date.now() + GO_DEADLINE_MS;
while (!existsSync(goFile)) {
  if (Date.now() > deadline) {
    process.stderr.write(`audit-child: no go file after ${GO_DEADLINE_MS} ms\n`);
    process.exit(3);
  }
}
let written = 0;
for (let index = 0; index < Number(countText); index += 1) {
  if (
    audit({ actor: "system", action: "test.race", result: "ok", target: `${label}-${index}` }).ok
  ) {
    written += 1;
  }
}
db.close();
process.stdout.write(`appended ${written}\n`);
