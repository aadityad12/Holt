import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = join(root, "scripts", "check-threat-model-links.sh");
const doc = readFileSync(join(root, "docs", "threat-model.md"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "holt-links-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function check(text) {
  const path = join(dir, "threat-model.md");
  writeFileSync(path, text);
  return spawnSync("bash", [script, path, root], { encoding: "utf8" });
}

const table = (cell) =>
  [
    "## 4. Who may do what",
    "",
    "| Action | Owner | Agent |",
    "| --- | --- | --- |",
    `| Push | Allowed | ${cell} |`,
    "",
    "## 5. Next",
  ].join("\n");

test("the threat model as it is passes", () => {
  const result = check(doc);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Blocked cells covered/);
});

test("a path that does not exist fails by name", () => {
  const result = check(`${doc}\nSee \`server/tests/boundaries/gone.test.ts\`.\n`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing path: server\/tests\/boundaries\/gone\.test\.ts/);
});

test("a Blocked cell without a test or script fails by name", () => {
  for (const cell of [
    "Blocked by the user split",
    "Blocked (`docs/threat-model.md`, `server/tests/boundaries/`)",
  ]) {
    const result = check(table(cell));
    assert.equal(result.status, 1, cell);
    assert.match(result.stderr, /uncovered cell: "Push" \/ "Agent"/);
  }
});

test("a script that only does something is not evidence of a block", () => {
  for (const cell of [
    "Blocked (`deploy/provision.sh`)",
    "Blocked (`scripts/run-boundaries.mjs`)",
    "Blocked (`server/src/auth/rules.ts`)",
  ]) {
    const result = check(table(cell));
    assert.equal(result.status, 1, cell);
    assert.match(result.stderr, /uncovered cell: "Push" \/ "Agent"/);
  }
  for (const cell of [
    "Blocked (`deploy/verify-boundary.sh`)",
    "Blocked (`scripts/check-contract.sh`)",
    "Blocked (`deploy/tests/test_deploy.py`)",
    "Blocked (`web/e2e/boundaries.spec.ts`)",
  ]) {
    assert.equal(check(table(cell)).status, 0, cell);
  }
});

test("a path with a line or an anchor is still checked", () => {
  for (const suffix of [":12", ":12-20", "#section"]) {
    const result = check(`${doc}\nSee \`server/tests/boundaries/gone.test.ts${suffix}\`.\n`);
    assert.equal(result.status, 1, suffix);
    assert.match(result.stderr, /missing path: server\/tests\/boundaries\/gone\.test\.ts/);
  }
  const real = check(`${doc}\nSee \`server/tests/boundaries/auth.test.ts:12\`.\n`);
  assert.equal(real.status, 0, real.stderr);
  // As the only proof of a block, it counts too.
  assert.equal(check(table("Blocked (`deploy/verify-boundary.sh:3`)")).status, 0);
});

test("a Blocked cell with a test passes, and a table with none fails", () => {
  assert.equal(check(table("Blocked (`deploy/verify-boundary.sh`)")).status, 0);
  const result = check(table("Allowed"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no Blocked cell found/);
});
