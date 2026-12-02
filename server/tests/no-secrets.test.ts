import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PATTERNS = [
  new RegExp(["ghp", "_", "[A-Za-z0-9]{20,}"].join("")),
  new RegExp(["github", "_pat_", "[A-Za-z0-9_]{20,}"].join("")),
  new RegExp(["tk_", "[A-Za-z0-9]{20,}"].join("")),
];

describe("no token literals in tracked files", () => {
  it("self tests each token pattern", () => {
    for (const [index, prefix] of ["ghp_", "github_pat_", "tk_"].entries()) {
      expect(PATTERNS[index]?.test(`${prefix}${"a".repeat(24)}`)).toBe(true);
    }
  });

  it("scans every tracked regular file without skipping binary bytes", () => {
    const paths = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT })
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    const scanned = new Set<string>();
    const hits: string[] = [];
    for (const path of paths) {
      const absolute = `${ROOT}/${path}`;
      if (lstatSync(absolute).isSymbolicLink()) continue;
      const text = readFileSync(absolute).toString("latin1");
      scanned.add(path.split("/")[0] ?? "");
      if (PATTERNS.some((pattern) => pattern.test(text))) hits.push(relative(ROOT, absolute));
    }
    for (const dir of ["deploy", "docs", "web", "shared", "server"])
      expect(scanned.has(dir)).toBe(true);
    expect(hits).toEqual([]);
  });
});
