import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeTempDir } from "./helpers.js";

/**
 * What another process does between our lstat and our open("wx"): it creates
 * the file first. "file" leaves a regular file with a loose mode, "directory"
 * leaves something that must be refused.
 */
const race: { winner: "file" | "directory" | undefined } = { winner: undefined };

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    chmodSync: vi.fn(actual.chmodSync),
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const [path, flags] = args;
      if (race.winner !== undefined && flags === "wx") {
        if (race.winner === "file") {
          writeFileSync(path as string, "", { mode: 0o644 });
          chmodSync(path as string, 0o644);
        } else {
          mkdirSync(path as string);
        }
        race.winner = undefined;
        throw Object.assign(new Error("file exists"), { code: "EEXIST" });
      }
      return actual.openSync(...args);
    },
  };
});

const { openDatabase } = await import("../src/db.js");

describe("prepareDatabaseFile when another process creates holt.db first", () => {
  it("accepts the file it finds and tightens its mode to 0600", () => {
    const dir = makeTempDir();
    race.winner = "file";
    const db = openDatabase(dir);
    db.close();
    expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
  });

  it("refuses what it finds when that is not a regular file", () => {
    const dir = makeTempDir();
    race.winner = "directory";
    expect(() => openDatabase(dir)).toThrow(/not a regular file/);
  });
});

it("names the sidecar when its mode cannot be tightened and preserves the cause", () => {
  const dir = makeTempDir();
  openDatabase(dir).close();
  const path = join(dir, "holt.db-wal");
  writeFileSync(path, "");
  chmodSync(path, 0o644);
  const cause = Object.assign(new Error("operation not permitted, chmod"), { code: "EPERM" });
  vi.mocked(chmodSync).mockImplementationOnce(() => {
    throw cause;
  });
  expect(() => openDatabase(dir, { fileMustExist: true })).toThrow(
    expect.objectContaining({ message: expect.stringContaining(path), cause }),
  );
});

it("refuses a sidecar that is replaced while its mode is tightened", () => {
  const dir = makeTempDir();
  openDatabase(dir).close();
  const path = join(dir, "holt.db-wal");
  writeFileSync(path, "");
  chmodSync(path, 0o644);
  vi.mocked(chmodSync).mockImplementationOnce(() => {
    // Someone with write access to the data directory swaps the file.
    writeFileSync(`${path}.new`, "", { mode: 0o600 });
    renameSync(`${path}.new`, path);
  });
  expect(() => openDatabase(dir, { fileMustExist: true })).toThrow(
    `${path} changed while its mode was set to 0600`,
  );
});
