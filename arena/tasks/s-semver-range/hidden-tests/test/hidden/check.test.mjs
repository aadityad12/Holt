import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareSemver, maxSatisfying, parseSemver, satisfies } from "../../src/semver.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("source files pass node --check", () => {
  for (const rel of ["src/semver.mjs", "src/cli.mjs"]) {
    execFileSync(process.execPath, ["--check", join(ROOT, rel)]);
  }
});

test("parseSemver rejects invalid versions and accepts valid SemVer 2.0.0 edge cases", () => {
  assert.equal(parseSemver("v1.2.3"), null);
  assert.equal(parseSemver("01.2.3"), null);
  assert.equal(parseSemver("1.02.3"), null);
  assert.equal(parseSemver("1.2.03"), null);
  assert.equal(parseSemver("1.2.3-01"), null);
  assert.equal(parseSemver("1.2.3-"), null);
  assert.equal(parseSemver("1.2.3+"), null);
  assert.equal(parseSemver(" 1.2.3"), null);
  assert.equal(parseSemver("1.2"), null);

  assert.deepEqual(parseSemver("0.0.0-0.0a+001.build"), {
    major: 0,
    minor: 0,
    patch: 0,
    prerelease: [0, "0a"],
    build: ["001", "build"],
  });
});

test("compareSemver follows full SemVer 2.0.0 precedence order", () => {
  const ordered = [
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
  assert.equal(compareSemver("1.0.0+abc", "1.0.0+xyz"), 0);
  assert.throws(() => compareSemver("bad", "1.0.0"), TypeError);
});

test("satisfies handles caret 0.x, tilde, hyphen, unions, and prerelease rules", () => {
  // Caret on 0.y.z and 0.0.z
  assert.equal(satisfies("0.2.9", "^0.2.3"), true);
  assert.equal(satisfies("0.3.0", "^0.2.3"), false);
  assert.equal(satisfies("0.0.3", "^0.0.3"), true);
  assert.equal(satisfies("0.0.4", "^0.0.3"), false);

  // Tilde
  assert.equal(satisfies("1.2.9", "~1.2.3"), true);
  assert.equal(satisfies("1.3.0", "~1.2.3"), false);

  // Hyphen range and AND intersections
  assert.equal(satisfies("1.2.3", "1.2.3 - 2.3.4"), true);
  assert.equal(satisfies("2.3.4", "1.2.3 - 2.3.4"), true);
  assert.equal(satisfies("2.3.5", "1.2.3 - 2.3.4"), false);
  assert.equal(satisfies("1.5.0", ">=1.0.0 <2.0.0"), true);
  assert.equal(satisfies("2.0.0", ">=1.0.0 <2.0.0"), false);

  // Prerelease inclusion rule
  assert.equal(satisfies("1.2.4-alpha.1", "^1.2.3"), false);
  assert.equal(satisfies("1.2.3-beta.2", "^1.2.3-beta.1"), true);
  assert.equal(satisfies("1.2.4-beta.1", "^1.2.3-beta.1"), false);
  assert.equal(satisfies("1.2.3", "^1.2.3-beta.1"), true);

  // Invalid versions vs invalid ranges
  assert.equal(satisfies("not-a-version", "^1.0.0"), false);
  assert.throws(() => satisfies("1.0.0", ""), SyntaxError);
  assert.throws(() => satisfies("1.0.0", "^1.0.0 || "), SyntaxError);
  assert.throws(() => satisfies("1.0.0", ">=1.2"), SyntaxError);
});

test("maxSatisfying ignores invalid versions and preserves first tie", () => {
  assert.equal(
    maxSatisfying(["bad", "1.2.3+first", "1.2.3+second", "1.2.0"], "^1.2.0"),
    "1.2.3+first",
  );
  assert.equal(maxSatisfying(["1.0.0", "2.0.0"], ">=3.0.0"), null);
  assert.throws(() => maxSatisfying(["1.0.0"], "invalid-range"), SyntaxError);
});

test("CLI runs end-to-end with exit codes 0, 1, and 2", () => {
  const ok = spawnSync(
    process.execPath,
    [join(ROOT, "src/cli.mjs"), "^1.2.0", "0.9.0", "1.2.5", "1.9.1", "2.0.0"],
    { encoding: "utf8" },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "1.9.1\n");

  const none = spawnSync(
    process.execPath,
    [join(ROOT, "src/cli.mjs"), "^3.0.0", "1.0.0", "2.0.0"],
    { encoding: "utf8" },
  );
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no match/i);

  const badRange = spawnSync(process.execPath, [join(ROOT, "src/cli.mjs"), "???", "1.0.0"], {
    encoding: "utf8",
  });
  assert.equal(badRange.status, 2);

  const missingArgs = spawnSync(process.execPath, [join(ROOT, "src/cli.mjs"), "^1.0.0"], {
    encoding: "utf8",
  });
  assert.equal(missingArgs.status, 2);
});
