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

function checkMarkdown(text, baseDir = root) {
  const path = join(dir, "README.md");
  writeFileSync(path, text);
  return spawnSync("bash", [script, "--markdown", path, baseDir], { encoding: "utf8" });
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

test("default invocation checks both docs/threat-model.md and README.md", () => {
  const result = spawnSync("bash", [script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Blocked cells covered/);
  assert.match(result.stdout, /README\.md: \d+ relative links exist/);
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

test("README.md relative links and heading anchors pass", () => {
  const result = spawnSync("bash", [script, "--markdown", join(root, "README.md"), root], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /README\.md: \d+ relative links exist \(\d+ anchors\)/);
});

test("markdown link check fails on missing files, directories, and broken anchors", () => {
  writeFileSync(
    join(dir, "target.md"),
    [
      "# Target Doc",
      "",
      "## Phone notifications (ntfy)",
      "",
      "```bash",
      "# not a heading",
      "```",
      "",
      "## Repeated",
      "",
      "## Repeated",
      "",
    ].join("\n"),
  );
  writeFileSync(join(dir, "code.ts"), "export const x = 1;\n");

  const valid = checkMarkdown(
    [
      "# Sample",
      "",
      "See [target](target.md#phone-notifications-ntfy), [second](target.md#repeated-1),",
      "[self](#sample), [code](code.ts), and [ext](https://example.com/nope).",
      "Inline `[ignored](missing.md)` and fenced blocks are skipped.",
      "",
      "```md",
      "[also ignored](missing.md#nope)",
      "```",
      "",
    ].join("\n"),
    dir,
  );
  assert.equal(valid.status, 0, valid.stderr);

  const missingFile = checkMarkdown("See [gone](missing.md).\n", dir);
  assert.equal(missingFile.status, 1);
  assert.match(missingFile.stderr, /missing file: missing\.md/);

  const badAnchor = checkMarkdown("See [nope](target.md#does-not-exist).\n", dir);
  assert.equal(badAnchor.status, 1);
  assert.match(badAnchor.stderr, /missing heading anchor: target\.md#does-not-exist/);

  const fenceHeading = checkMarkdown("See [comment](target.md#not-a-heading).\n", dir);
  assert.equal(fenceHeading.status, 1);
  assert.match(fenceHeading.stderr, /missing heading anchor: target\.md#not-a-heading/);

  const dirLink = checkMarkdown("See [folder](.).\n", dir);
  assert.equal(dirLink.status, 1);
  assert.match(dirLink.stderr, /does not point to a file: \./);

  const codeAnchor = checkMarkdown("See [code](code.ts#x).\n", dir);
  assert.equal(codeAnchor.status, 1);
  assert.match(codeAnchor.stderr, /anchor on non-markdown file: code\.ts#x/);

  const badSelf = checkMarkdown("# Top\n\nSee [bad](#missing).\n", dir);
  assert.equal(badSelf.status, 1);
  assert.match(badSelf.stderr, /missing heading anchor: #missing/);

  const noLinks = checkMarkdown("# Just text\n\nNo links here.\n", dir);
  assert.equal(noLinks.status, 1);
  assert.match(noLinks.stderr, /no relative links found/);
});
