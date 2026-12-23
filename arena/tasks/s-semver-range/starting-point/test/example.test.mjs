import assert from "node:assert/strict";
import test from "node:test";
import { compareSemver, maxSatisfying, parseSemver, satisfies } from "../src/semver.mjs";

test("parses and compares basic versions", () => {
  assert.deepEqual(parseSemver("1.2.3-beta.1+build.42"), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ["beta", 1],
    build: ["build", "42"],
  });
  assert.equal(compareSemver("1.2.3", "1.2.4"), -1);
  assert.equal(compareSemver("1.2.3", "1.2.3-alpha.1"), 1);
});

test("evaluates basic caret and union ranges", () => {
  assert.equal(satisfies("1.4.0", "^1.2.3"), true);
  assert.equal(satisfies("2.0.0", "^1.2.3"), false);
  assert.equal(maxSatisfying(["1.0.0", "1.5.2", "2.1.0"], "^1.2.0 || ~2.1.0"), "2.1.0");
});
