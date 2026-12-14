import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, type Stats } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PATTERNS = [
  new RegExp(["gh[pousr]", "_", "[A-Za-z0-9]{20,}"].join("")),
  new RegExp(["github", "_pat_", "[A-Za-z0-9_]{20,}"].join("")),
  new RegExp(["tk_", "[A-Za-z0-9]{20,}"].join("")),
  new RegExp(["hst_", "[A-Za-z0-9]{20,}"].join("")),
];

describe("no token literals in tracked files", () => {
  it("self tests each token pattern", () => {
    const samples = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "tk_", "hst_"];
    for (const prefix of samples) {
      const sample = `${prefix}${"a".repeat(24)}`;
      expect(
        PATTERNS.some((pattern) => pattern.test(sample)),
        prefix,
      ).toBe(true);
    }
    for (const prefix of ["ghx_", "gh_", "ghp"]) {
      const sample = `${prefix}${"a".repeat(24)}`;
      expect(
        PATTERNS.some((pattern) => pattern.test(sample)),
        prefix,
      ).toBe(false);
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
      let stat: Stats;
      try {
        stat = lstatSync(absolute);
      } catch (error) {
        // A tracked file deleted from the working tree has nothing to scan.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      // Symlinks, submodule entries and other directories are not regular files.
      if (!stat.isFile()) continue;
      const text = readFileSync(absolute).toString("latin1");
      scanned.add(path.split("/")[0] ?? "");
      if (PATTERNS.some((pattern) => pattern.test(text))) hits.push(relative(ROOT, absolute));
    }
    for (const dir of [".github", "deploy", "docs", "scripts", "web", "shared", "server"])
      expect(scanned.has(dir)).toBe(true);
    expect(hits).toEqual([]);
  });
});
