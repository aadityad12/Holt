/** The config reader must see exactly what git sees, so it is compared with git itself. */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configKey, parseGitConfig } from "../src/workspaces/git-config.js";
import { isBranchRef, isOriginFetchRefspec, isValidGitRefname } from "../src/workspaces/refname.js";
import { makeTempDir } from "./helpers.js";

/** git's settings, without those before any section: they name nothing git uses. */
function gitReads(path: string): [string, string | undefined][] | "error" {
  let output: string;
  try {
    output = execFileSync("git", ["config", "--file", path, "--no-includes", "--null", "--list"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString("utf8");
  } catch {
    return "error";
  }
  return output
    .split("\0")
    .slice(0, -1)
    .map((record): [string, string | undefined] => {
      const split = record.indexOf("\n");
      return split < 0 ? [record, undefined] : [record.slice(0, split), record.slice(split + 1)];
    })
    .filter(([key]) => key.includes("."));
}

function holtReads(text: string): [string, string | undefined][] | "error" {
  const parsed = parseGitConfig(Buffer.from(text, "utf8"));
  return parsed.error === undefined
    ? parsed.entries.map((entry) => [configKey(entry), entry.value])
    : "error";
}

const TRICKY: [string, string][] = [
  ["plain", "[core]\n\tfsmonitor = /tmp/x\n"],
  ["mixed case", "[CoRe]\n\tFsMonitor = /tmp/x\n"],
  ["a setting on the header's line", "[core] fsmonitor = x\n"],
  ["two headers on one line", "[a][core] pager = x\n"],
  ["no final newline", "[core]\n\tpager = x"],
  ["CRLF", "[core]\r\n\tpager = x\r\n"],
  ["a byte order mark", "\ufeff[core]\n\tpager = x\n"],
  ["a continued value", "[core]\n\tpager = a\\\nb\n"],
  ["a quoted value with a comment mark", '[alias]\n\tst = "!sh -c x # y"\n'],
  ["quotes in the middle", '[alias]\n\tst = ""!sh\n'],
  ["a trailing comment", "[core]\n\tpager = x  # c\n\teditor = y ; d\n"],
  ["leading and trailing space", "[core]\n\tpager =    a b   \n"],
  ["escapes", '[core]\n\tpager = a\\tb\\n\\\\\\"c\n'],
  ["a quoted subsection", '[url "https://evil/"]\n\tinsteadOf = https://github.com/\n'],
  ["an escaped quote in a subsection", '[filter "a\\"b]"]\n\tclean = x\n'],
  ["the old dotted subsection", "[Filter.LFS]\n\tsmudge = x\n"],
  ["dots before a quoted subsection", '[a.B "C"]\n\td = e\n'],
  ["an empty subsection", '[a ""]\n\tb = c\n'],
  ["a name with no value", "[core]\n\tpager\n"],
  ["an empty value", "[core]\n\tpager =\n"],
  ["unicode", '[remote "é"]\n\tpushurl = ü\n'],
  ["a comment after a name", "[core]\n\tpager # x\n"],
  ["an open quote", '[core]\n\tpager = "x\n'],
  ["a bad escape", "[core]\n\tpager = \\x\n"],
  ["an open header", "[core\n"],
  ["a name with an underscore", "[core]\n\ta_b = 1\n"],
  ["a value outside quotes after a header", '[a "b" ]\n'],
];

describe("parseGitConfig", () => {
  it.each(TRICKY)("reads %s as git does", (_label, text) => {
    const path = join(makeTempDir(), "config");
    writeFileSync(path, text);
    expect(holtReads(text)).toEqual(gitReads(path));
  });

  it("refuses a NUL byte, where git's strings would end", () => {
    expect(parseGitConfig(Buffer.from("[core]\n\tpager = a\0b\n")).error).toBe(
      "it holds a NUL byte",
    );
  });

  it.each([
    ["an include path", "[include]\n\tpath = a\xff\n"],
    ["a subsection", '[filter "\xc3"]\n\tclean = x\n'],
    ["a comment", "# \xfe\n"],
  ])("refuses bytes in %s that are not UTF-8", (_label, text) => {
    expect(parseGitConfig(Buffer.from(text, "latin1"))).toEqual({
      entries: [],
      error: "it is not valid UTF-8",
    });
  });

  it.each([
    ["two spaces", "a  b", "a b", true],
    ["a tab", "a\tb", "a b", true],
    ["a run before a quote", 'a \t "b"', "a b", true],
    ["one space", "a b", "a b", undefined],
    ["space inside quotes", '"a \t b"', "a \t b", undefined],
    ["space around the value", "\t a \t ", "a", undefined],
    ["space before a comment", "a  # c", "a", undefined],
  ])("reads %s inside a value as one space, and says so", (_label, written, value, respaced) => {
    const [entry] = parseGitConfig(Buffer.from(`[core]\n\tpager = ${written}\n`)).entries;
    expect([entry?.value, entry?.respaced]).toEqual([value, respaced]);
  });

  it("keeps what it read before an error", () => {
    const parsed = parseGitConfig(Buffer.from("[core]\n\tpager = x\n\t=\n"));
    expect(parsed.entries.map(configKey)).toEqual(["core.pager"]);
    expect(parsed.error).toBe("it is not valid git config (line 3)");
  });
});

describe("ref names with dots", () => {
  it("allows a dot at the end of a part, but not at the end of the name", () => {
    expect(isValidGitRefname("refs/heads/topic./child")).toBe(true);
    expect(isBranchRef("refs/heads/topic./child")).toBe(true);
    for (const name of [
      "refs/heads/topic.",
      "refs/heads/.topic/child",
      "refs/heads/topic.lock/child",
      "refs/heads/a..b",
    ]) {
      expect(isValidGitRefname(name)).toBe(false);
    }
    expect(isOriginFetchRefspec("refs/heads/topic./*:refs/remotes/origin/topic./*")).toBe(true);
    expect(isOriginFetchRefspec("refs/heads/topic.:refs/remotes/origin/topic")).toBe(false);
  });
});
