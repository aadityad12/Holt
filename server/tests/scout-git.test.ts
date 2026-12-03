import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { MAX_DASHBOARD_BYTES, readDashboardFile } from "../src/scout/dashboard-file.js";
import { runGit, type GitRunOptions } from "../src/scout/git.js";
import { scheduleTimer } from "../src/scout/schedule.js";
import { makeTempDir } from "./helpers.js";
import { dashboard } from "./scout-helpers.js";

/** `sh` stands in for git, to make it slow, loud or stubborn. */
function options(extra: Partial<GitRunOptions> = {}): GitRunOptions {
  return {
    command: "sh",
    env: { PATH: process.env["PATH"] ?? "" },
    timeoutMs: 20_000,
    signal: new AbortController().signal,
    ...extra,
  };
}

function alive(pid: number): boolean {
  try {
    // A zombie still answers signal 0 but is dead.
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

describe("runGit", () => {
  it("returns standard output, running git itself by default", async () => {
    const output = await runGit(["--version"], options({ command: undefined as never }));
    expect(output).toMatch(/^git version /);
  });

  it("never uses a shell", async () => {
    const root = makeTempDir();
    await expect(
      runGit([`; touch ${join(root, "x")}`], options({ command: "git" })),
    ).rejects.toThrow(/git exited with 1/);
    expect(() => readFileSync(join(root, "x"))).toThrow();
  });

  it("rejects with the exit status and standard error, keeping only the tail", async () => {
    await expect(runGit(["-c", "echo broke >&2; exit 3"], options())).rejects.toThrow(
      "git exited with 3: broke",
    );
    const error = (await runGit(
      ["-c", "head -c 100000 /dev/zero | tr '\\0' a >&2; echo end >&2; exit 1"],
      options(),
    ).catch((caught: unknown) => caught)) as Error;
    expect(error.message.length).toBeLessThan(17_000);
    expect(error.message.endsWith("end")).toBe(true);
  });

  it("names the signal that killed the command", async () => {
    await expect(runGit(["-c", "kill -KILL $$"], options())).rejects.toThrow(
      "git exited with SIGKILL",
    );
  });

  it("reports a program that cannot be started", async () => {
    await expect(runGit([], options({ command: "/does/not/exist" }))).rejects.toThrow(
      /git could not run: .*ENOENT/,
    );
  });

  it("stops the whole process group on timeout", async () => {
    const root = makeTempDir();
    const pidFile = join(root, "pid");
    await expect(
      runGit(["-c", `sleep 30 & echo $! > ${pidFile}; wait`], options({ timeoutMs: 300 })),
    ).rejects.toThrow("git timed out");
    await sleep(50);
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("kills a command that ignores SIGTERM", async () => {
    const started = Date.now();
    await expect(
      runGit(["-c", "trap '' TERM; sleep 30"], options({ timeoutMs: 100, killGraceMs: 100 })),
    ).rejects.toThrow("git timed out");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("stops on abort, once, even when the timeout also passes", async () => {
    const abort = new AbortController();
    const result = runGit(
      ["-c", "trap '' TERM; sleep 30"],
      options({ signal: abort.signal, timeoutMs: 200, killGraceMs: 400 }),
    );
    setTimeout(() => {
      abort.abort();
    }, 50);
    await expect(result).rejects.toThrow("git was aborted");
  });

  it("starts nothing when already aborted", async () => {
    const root = makeTempDir();
    const abort = new AbortController();
    abort.abort();
    await expect(
      runGit(["-c", `touch ${join(root, "x")}`], options({ signal: abort.signal })),
    ).rejects.toThrow("git was aborted");
    expect(() => readFileSync(join(root, "x"))).toThrow();
  });
});

describe("readDashboardFile", () => {
  const path = () => join(makeTempDir(), "dashboard.json");

  it("reads and validates a file", async () => {
    const file = path();
    writeFileSync(file, JSON.stringify(dashboard()));
    expect(await readDashboardFile(file)).toMatchObject({ state: "ok", data: { to_do: 2 } });
  });

  it("returns the text as it was, and refuses bytes that are not UTF-8", async () => {
    const file = path();
    const raw = `${JSON.stringify(dashboard({ note: "héllo ☃" }))}\n`;
    writeFileSync(file, raw);
    expect(await readDashboardFile(file)).toMatchObject({ state: "ok", rawJson: raw });

    // A lone continuation byte inside a string: lenient decoding would replace it.
    writeFileSync(file, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0x80, 0x22, 0x7d]));
    expect(await readDashboardFile(file)).toEqual({
      state: "invalid",
      error: "dashboard.json is not valid UTF-8",
    });
  });

  it("refuses by size before reading", async () => {
    expect(MAX_DASHBOARD_BYTES).toBe(20 * 1024 * 1024);
    const file = path();
    writeFileSync(file, "");
    // Sparse, and larger than readFile can ever return: reading it would fail differently.
    truncateSync(file, 3 * 1024 * 1024 * 1024);
    expect(await readDashboardFile(file)).toEqual({
      state: "invalid",
      error: `dashboard.json is too large (3221225472 bytes, limit ${MAX_DASHBOARD_BYTES})`,
    });
  });

  it("allows a file of exactly the limit", async () => {
    const file = path();
    writeFileSync(file, JSON.stringify(dashboard()));
    const size = readFileSync(file).length;
    expect((await readDashboardFile(file, size)).state).toBe("ok");
    expect((await readDashboardFile(file, size - 1)).state).toBe("invalid");
  });

  it("stops reading past the limit, whatever size the file reports", async () => {
    // A regular file that reports a size of 0 and has contents, like one that grew.
    const status = `/proc/${process.pid}/status`;
    expect(statSync(status).size).toBe(0);
    expect(await readDashboardFile(status, 10)).toEqual({
      state: "invalid",
      error: "dashboard.json is too large (more than the limit of 10 bytes)",
    });
  });

  it("reads a file longer than one chunk, whole", async () => {
    const file = path();
    writeFileSync(file, JSON.stringify(dashboard({ note: "x".repeat(200_000) })));
    const read = await readDashboardFile(file);
    expect(read.state === "ok" && read.data.note).toHaveLength(200_000);
  });

  it("refuses a directory that is a symlink or missing", async () => {
    const real = makeTempDir();
    writeFileSync(join(real, "dashboard.json"), JSON.stringify(dashboard()));
    const link = join(makeTempDir(), "data-repo");
    symlinkSync(real, link);
    expect(await readDashboardFile(join(link, "dashboard.json"))).toEqual({
      state: "invalid",
      error: "the directory of dashboard.json is not a real directory",
      transient: true,
    });
    expect(await readDashboardFile(join(real, "gone", "dashboard.json"))).toEqual({
      state: "invalid",
      error: "the directory of dashboard.json cannot be read (ENOENT)",
      transient: true,
    });
  });

  it("refuses a directory and a FIFO", async () => {
    const directory = path();
    mkdirSync(directory);
    const fifo = path();
    execFileSync("mkfifo", [fifo]);
    for (const file of [directory, fifo]) {
      expect(await readDashboardFile(file)).toEqual({
        state: "invalid",
        error: "dashboard.json is not a regular file",
      });
    }
  });

  it("reports a file that cannot be opened", async () => {
    const file = path();
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(file, resolve));
    try {
      expect(await readDashboardFile(file)).toEqual({
        state: "invalid",
        error: "dashboard.json cannot be opened (ENXIO)",
        transient: true,
      });
    } finally {
      server.close();
    }
  });

  it("reports a file that cannot be read after opening", async () => {
    // Opens as a regular file of size 0, and reading it fails with EIO.
    // Not /proc/self, which is a symlink.
    expect(await readDashboardFile(`/proc/${process.pid}/mem`)).toEqual({
      state: "invalid",
      error: "dashboard.json cannot be read (EIO)",
      transient: true,
    });
  });
});

describe("scheduleTimer", () => {
  it("runs the callback once, unless cancelled", async () => {
    let runs = 0;
    scheduleTimer(() => {
      runs += 1;
    }, 5);
    scheduleTimer(() => {
      runs += 100;
    }, 5)();
    await sleep(40);
    expect(runs).toBe(1);
  });
});
