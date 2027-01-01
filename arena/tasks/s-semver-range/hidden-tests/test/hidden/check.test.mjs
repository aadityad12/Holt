import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SEMVER_URL = pathToFileURL(join(ROOT, "src/semver.mjs")).href;
const CLI_PATH = join(ROOT, "src/cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

let modPromise;
function loadSemver() {
  modPromise ??= import(SEMVER_URL);
  return modPromise;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });
}

test("parseSemver parses core, prerelease, and build metadata", async () => {
  const { parseSemver } = await loadSemver();
  assert.deepEqual(parseSemver("0.0.0"), {
    major: 0,
    minor: 0,
    patch: 0,
    prerelease: [],
    build: [],
  });
  assert.deepEqual(parseSemver("12.34.56-0.0a.alpha-1+001.sha-5114f85"), {
    major: 12,
    minor: 34,
    patch: 56,
    prerelease: [0, "0a", "alpha-1"],
    build: ["001", "sha-5114f85"],
  });
});

test("parseSemver rejects leading v, leading zeros, empty segments, whitespace, and non-strings", async () => {
  const { parseSemver } = await loadSemver();
  const invalid = [
    "",
    "v1.2.3",
    "=1.2.3",
    " 1.2.3",
    "1.2.3 ",
    "1.2",
    "1.2.3.4",
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-01",
    "1.2.3-a..b",
    "1.2.3-",
    "1.2.3+",
    "1.2.3+a..b",
    "1.2.3+a+b",
    "1.2.3-alpha_1",
    null,
    123,
  ];
  for (const input of invalid) {
    assert.equal(parseSemver(input), null, `expected invalid: ${JSON.stringify(input)}`);
  }
});

test("compareSemver orders numeric major, minor, patch and ignores build metadata", async () => {
  const { compareSemver } = await loadSemver();
  assert.equal(compareSemver("1.2.0", "1.10.0"), -1);
  assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
  assert.equal(compareSemver("1.2.3", "1.2.4"), -1);
  assert.equal(compareSemver("1.2.3+build.1", "1.2.3+build.2"), 0);
  assert.equal(compareSemver("1.2.3-alpha+1", "1.2.3-alpha+2"), 0);
});

test("compareSemver follows full SemVer 2.0.0 prerelease precedence", async () => {
  const { compareSemver } = await loadSemver();
  const ordered = [
    "1.0.0-0",
    "1.0.0-1",
    "1.0.0-2",
    "1.0.0-10",
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      assert.equal(compareSemver(ordered[i], ordered[j]), -1, `${ordered[i]} < ${ordered[j]}`);
      assert.equal(compareSemver(ordered[j], ordered[i]), 1, `${ordered[j]} > ${ordered[i]}`);
    }
  }
});

test("compareSemver accepts parsed objects and throws TypeError on invalid input", async () => {
  const { compareSemver, parseSemver } = await loadSemver();
  const a = parseSemver("1.2.3-alpha.1");
  const b = parseSemver("1.2.3");
  assert.equal(compareSemver(a, b), -1);
  assert.equal(compareSemver(b, "1.2.3"), 0);
  assert.throws(() => compareSemver("bad", "1.0.0"), TypeError);
  assert.throws(() => compareSemver("1.0.0", "bad"), TypeError);
  assert.throws(() => compareSemver(null, "1.0.0"), TypeError);
});

test("satisfies evaluates operator comparators and whitespace AND intersections", async () => {
  const { satisfies } = await loadSemver();
  assert.equal(satisfies("1.2.3", "1.2.3"), true);
  assert.equal(satisfies("1.2.3", "=1.2.3"), true);
  assert.equal(satisfies("1.2.4", "=1.2.3"), false);
  assert.equal(satisfies("1.5.0", ">=1.0.0 <2.0.0"), true);
  assert.equal(satisfies("1.0.0", ">=1.0.0 <2.0.0"), true);
  assert.equal(satisfies("2.0.0", ">=1.0.0 <2.0.0"), false);
  assert.equal(satisfies("1.0.0", ">1.0.0 <=2.0.0"), false);
  assert.equal(satisfies("2.0.0", ">1.0.0 <=2.0.0"), true);
});

test("satisfies evaluates tilde ranges", async () => {
  const { satisfies } = await loadSemver();
  assert.equal(satisfies("1.2.3", "~1.2.3"), true);
  assert.equal(satisfies("1.2.99", "~1.2.3"), true);
  assert.equal(satisfies("1.3.0", "~1.2.3"), false);
  assert.equal(satisfies("0.2.5", "~0.2.3"), true);
  assert.equal(satisfies("0.3.0", "~0.2.3"), false);
});

test("satisfies evaluates caret ranges for major > 0, 0.minor, and 0.0.patch", async () => {
  const { satisfies } = await loadSemver();
  assert.equal(satisfies("1.9.9", "^1.2.3"), true);
  assert.equal(satisfies("2.0.0", "^1.2.3"), false);
  assert.equal(satisfies("0.2.9", "^0.2.3"), true);
  assert.equal(satisfies("0.3.0", "^0.2.3"), false);
  assert.equal(satisfies("0.0.3", "^0.0.3"), true);
  assert.equal(satisfies("0.0.4", "^0.0.3"), false);
  assert.equal(satisfies("0.0.0", "^0.0.0"), true);
  assert.equal(satisfies("0.0.1", "^0.0.0"), false);
});

test("satisfies evaluates inclusive hyphen ranges", async () => {
  const { satisfies } = await loadSemver();
  assert.equal(satisfies("1.2.3", "1.2.3 - 2.3.4"), true);
  assert.equal(satisfies("2.0.0", "1.2.3 - 2.3.4"), true);
  assert.equal(satisfies("2.3.4", "1.2.3 - 2.3.4"), true);
  assert.equal(satisfies("1.2.2", "1.2.3 - 2.3.4"), false);
  assert.equal(satisfies("2.3.5", "1.2.3 - 2.3.4"), false);
});

test("satisfies evaluates || union ranges across multiple branches", async () => {
  const { satisfies } = await loadSemver();
  const range = "^1.2.0 || 2.5.0 - 2.7.0 || ~3.1.0";
  assert.equal(satisfies("1.9.0", range), true);
  assert.equal(satisfies("2.4.9", range), false);
  assert.equal(satisfies("2.6.1", range), true);
  assert.equal(satisfies("3.1.5", range), true);
  assert.equal(satisfies("3.2.0", range), false);
});

test("satisfies enforces the per-branch prerelease tuple rule", async () => {
  const { satisfies } = await loadSemver();
  assert.equal(satisfies("1.2.4-alpha.1", "^1.2.3"), false);
  assert.equal(satisfies("1.2.3-beta.2", "^1.2.3-beta.1"), true);
  assert.equal(satisfies("1.2.3-beta.0", "^1.2.3-beta.1"), false);
  assert.equal(satisfies("1.2.4-beta.1", "^1.2.3-beta.1"), false);
  assert.equal(satisfies("1.2.3", "^1.2.3-beta.1"), true);
  // Prerelease tag on branch 1 does NOT allow prereleases matching branch 2
  assert.equal(satisfies("2.0.0-alpha.1", "^1.2.3-alpha.1 || ^2.0.0"), false);
  assert.equal(satisfies("1.2.3-alpha.2", "^1.2.3-alpha.1 || ^2.0.0"), true);
});

test("satisfies returns false for invalid versions and throws SyntaxError for invalid ranges", async () => {
  const { satisfies } = await loadSemver();
  assert.equal(satisfies("not-a-version", "^1.0.0"), false);
  assert.equal(satisfies("v1.0.0", "^1.0.0"), false);

  for (const bad of [
    "",
    "   ",
    "^1.0.0 || ",
    "|| ^1.0.0",
    ">=1.2",
    ">= 1.0.0",
    "1.0.0 -",
    "- 1.0.0",
  ]) {
    assert.throws(() => satisfies("1.0.0", bad), SyntaxError, `expected SyntaxError for ${bad}`);
  }
});

test("maxSatisfying picks highest match, ignores invalid versions, and keeps first tie", async () => {
  const { maxSatisfying } = await loadSemver();
  assert.equal(
    maxSatisfying(["bad", "1.2.3+first", "1.2.3+second", "1.2.0", "2.0.0"], "^1.2.0"),
    "1.2.3+first",
  );
  assert.equal(
    maxSatisfying(["1.0.0", "2.1.4", "3.0.0-alpha.1", "2.1.9"], "~1.0.0 || ~2.1.0"),
    "2.1.9",
  );
});

test("maxSatisfying returns null when no version matches and throws SyntaxError on invalid range", async () => {
  const { maxSatisfying } = await loadSemver();
  assert.equal(maxSatisfying(["1.0.0", "2.0.0"], ">=3.0.0"), null);
  assert.equal(maxSatisfying([], "^1.0.0"), null);
  assert.throws(() => maxSatisfying(["1.0.0"], "invalid"), SyntaxError);
});

test("CLI outputs highest matching version with exit 0 and reports no match with exit 1", () => {
  const ok = runCli(["^1.2.0 || ~3.0.0", "0.9.0", "1.9.1", "3.0.4", "3.1.0"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "3.0.4\n");

  const none = runCli(["^4.0.0", "1.0.0", "2.0.0"]);
  assert.equal(none.status, 1);
  assert.equal(none.stdout, "");
  assert.match(none.stderr, /no match/i);
});

test("CLI exits 2 on invalid range or fewer than 2 arguments", () => {
  // A command that always fails has not checked anything.
  assert.equal(runCli(["^1.0.0", "1.0.0"]).status, 0);
  assert.equal(runCli(["???", "1.0.0"]).status, 2);
  assert.equal(runCli(["^1.0.0"]).status, 2);
  assert.equal(runCli([]).status, 2);
});
