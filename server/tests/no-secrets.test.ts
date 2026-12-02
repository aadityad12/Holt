import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Built from pieces so this file does not itself contain a token literal. */
const TOKEN_SOURCE = [
  ["gh", "[pousr]", "_", "[A-Za-z0-9]{20,}"].join(""),
  ["github", "_pat_", "[A-Za-z0-9_]{20,}"].join(""),
  ["tk_", "[A-Za-z0-9]{20,}"].join(""),
].join("|");

const TOKEN_PATTERN = new RegExp(TOKEN_SOURCE);

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage"]);

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP_DIRS.has(entry.name)) {
      return [];
    }
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

describe("no token literals in the tree", () => {
  it("matches a token only once it is assembled at run time", () => {
    const sample = ["ghp", "_", "a".repeat(20)].join("");
    expect(TOKEN_PATTERN.test(sample)).toBe(true);
    expect(TOKEN_PATTERN.test("ghp_short")).toBe(false);
  });

  it("finds no github or ntfy token text in source or fixtures", () => {
    const hits: string[] = [];
    for (const path of filesUnder(ROOT)) {
      const bytes = readFileSync(path);
      if (bytes.includes(0)) {
        continue;
      }
      if (TOKEN_PATTERN.test(bytes.toString("utf8"))) {
        hits.push(relative(ROOT, path));
      }
    }
    expect(hits).toEqual([]);
  });
});
